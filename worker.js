const API_PREFIX = "/api/reservations";
const MAX_BODY_BYTES = 100_000;

function jsonResponse(body, status, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  if (status === 204) return new Response(null, { status, headers });
  return new Response(JSON.stringify(body), { status, headers });
}

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return "";
  const allowed = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  return allowed.includes("*") || allowed.includes(origin) ? origin : null;
}

function decodeContent(content) {
  const binary = atob(content.replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeContent(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function githubHeaders(env) {
  return {
    "Accept": "application/vnd.github+json",
    "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "reveillon-reservations-worker"
  };
}

function fileUrl(env) {
  const [owner, repository] = (env.GITHUB_REPOSITORY || "").split("/");
  if (!owner || !repository || !env.GITHUB_FILE_PATH) throw new Error("Configuration du dépôt GitHub manquante.");
  return `https://api.github.com/repos/${owner}/${repository}/contents/${env.GITHUB_FILE_PATH.split("/").map(encodeURIComponent).join("/")}`;
}

async function readFile(env) {
  if (!env.GITHUB_TOKEN) throw new Error("Le secret GITHUB_TOKEN n’est pas configuré dans le Worker.");
  const response = await fetch(fileUrl(env), { headers: githubHeaders(env), cf: { cacheTtl: 0, cacheEverything: false } });
  if (!response.ok) {
    const status = response.status;
    if (status === 404) throw new Error("Le fichier de réservations est introuvable dans le dépôt GitHub.");
    if (status === 401 || status === 403) throw new Error("GitHub a refusé l’accès. Vérifiez le secret et les droits du jeton.");
    throw new Error(`GitHub ne répond pas correctement (HTTP ${status}).`);
  }
  const file = await response.json();
  if (file.type !== "file" || !file.sha || typeof file.content !== "string") throw new Error("Le fichier GitHub n’a pas le format attendu.");
  let data;
  try { data = JSON.parse(decodeContent(file.content)); }
  catch { throw new Error("Le fichier JSON des réservations est invalide."); }
  return { data, version: file.sha, updatedAt: new Date().toISOString() };
}

function validData(data) {
  if (!data || data.version !== 1 || !data.reservations || typeof data.reservations !== "object" || Array.isArray(data.reservations) || !data.notes || typeof data.notes !== "object" || Array.isArray(data.notes) || !Array.isArray(data.customItems)) return false;
  if (data.customItems.some(item => typeof item !== "string" || !item.trim() || item.length > 80)) return false;
  for (const [dish, guest] of Object.entries(data.reservations)) {
    if (!dish.trim() || dish.length > 80 || typeof guest !== "string" || guest.length > 100) return false;
  }
  for (const [dish, note] of Object.entries(data.notes)) {
    if (!dish.trim() || dish.length > 80 || typeof note !== "string" || note.length > 500) return false;
  }
  return true;
}

async function handle(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  if (url.pathname !== API_PREFIX) return jsonResponse({ error: "Route introuvable." }, 404, allowedOrigin(request, env) || "");

  const origin = allowedOrigin(request, env);
  if (request.headers.has("Origin") && origin === null) return jsonResponse({ error: "Cette origine n’est pas autorisée." }, 403, "");
  if (request.method === "OPTIONS") return jsonResponse({}, 204, origin || "");

  try {
    if (request.method === "GET") return jsonResponse(await readFile(env), 200, origin || "");
    if (request.method !== "PUT") return jsonResponse({ error: "Méthode non autorisée." }, 405, origin || "");

    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) return jsonResponse({ error: "Les données dépassent la taille autorisée." }, 413, origin || "");
    let input;
    try { input = JSON.parse(rawBody); }
    catch { return jsonResponse({ error: "Le corps de la requête n’est pas un JSON valide." }, 400, origin || ""); }
    if (!input || typeof input.version !== "string" || !validData(input.data)) {
      return jsonResponse({ error: "Données invalides ou version distante manquante." }, 400, origin || "");
    }

    const current = await readFile(env);
    if (current.version !== input.version) {
      return jsonResponse({ error: "conflict", message: "Le fichier GitHub a été modifié depuis la dernière lecture.", current }, 409, origin || "");
    }

    const response = await fetch(fileUrl(env), {
      method: "PUT",
      headers: { ...githubHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Synchronise les réservations du réveillon",
        content: encodeContent(JSON.stringify(input.data, null, 2) + "\n"),
        sha: current.version
      })
    });
    if (response.status === 409 || response.status === 422) {
      const latest = await readFile(env);
      return jsonResponse({ error: "conflict", message: "Une modification GitHub est arrivée en même temps. Les données récentes ont été relues.", current: latest }, 409, origin || "");
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) return jsonResponse({ error: "GitHub a refusé l’écriture. Vérifiez que le jeton autorise l’écriture du contenu du dépôt." }, 502, origin || "");
      return jsonResponse({ error: `Échec de l’enregistrement sur GitHub (HTTP ${response.status}).` }, 502, origin || "");
    }
    const result = await response.json();
    return jsonResponse({ data: input.data, version: result.content.sha, updatedAt: result.commit?.committer?.date || new Date().toISOString() }, 200, origin || "");
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Erreur inattendue du service de synchronisation." }, 500, allowedOrigin(request, env) || "");
  }
}

export default {
  fetch(request, env) {
    return handle(request, env);
  }
};
