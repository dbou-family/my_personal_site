const REPOSITORY = "dbou-family/my_personal_site";
const FILE_PATH = "reservations-reveillon-2027.json";
const MAX_BODY_BYTES = 100_000;
const ALLOWED_ORIGINS = new Set([
  "https://my-personal-site-evp.pages.dev",
  "https://my-personal-site.dbou-family.workers.dev"
]);

function response(request, body, status = 200) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
  const origin = request.headers.get("Origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, PUT, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers });
}

function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || ALLOWED_ORIGINS.has(origin);
}

function fileUrl() {
  const [owner, repository] = REPOSITORY.split("/");
  return `https://api.github.com/repos/${owner}/${repository}/contents/${FILE_PATH}`;
}

function githubHeaders(token) {
  return {
    "Accept": "application/vnd.github+json",
    "Authorization": `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "reveillon-reservations-pages-function"
  };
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

async function readFile(token) {
  if (!token) throw new Error("Le secret GITHUB_TOKEN n’est pas configuré dans Cloudflare Pages.");
  const result = await fetch(fileUrl(), { headers: githubHeaders(token) });
  if (!result.ok) {
    if (result.status === 404) throw new Error("Le fichier de réservations est introuvable dans le dépôt GitHub.");
    if (result.status === 401 || result.status === 403) throw new Error("GitHub a refusé l’accès. Vérifiez le secret et les droits du jeton.");
    throw new Error(`GitHub ne répond pas correctement (HTTP ${result.status}).`);
  }
  const file = await result.json();
  if (!file.sha || typeof file.content !== "string") throw new Error("Le fichier GitHub n’a pas le format attendu.");
  let data;
  try { data = JSON.parse(decodeContent(file.content)); }
  catch { throw new Error("Le fichier JSON des réservations est invalide."); }
  if (!validData(data)) throw new Error("Le fichier JSON des réservations contient des données invalides.");
  return { data, version: file.sha, updatedAt: new Date().toISOString() };
}

export async function onRequestOptions({ request }) {
  if (!checkOrigin(request)) return response(request, { error: "Cette origine n’est pas autorisée." }, 403);
  return response(request, {}, 204);
}

export async function onRequestGet({ request, env }) {
  if (!checkOrigin(request)) return response(request, { error: "Cette origine n’est pas autorisée." }, 403);
  try { return response(request, await readFile(env.GITHUB_TOKEN)); }
  catch (error) { return response(request, { error: error instanceof Error ? error.message : "Erreur de lecture des réservations." }, 500); }
}

export async function onRequestPut({ request, env }) {
  if (!checkOrigin(request)) return response(request, { error: "Cette origine n’est pas autorisée." }, 403);
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) return response(request, { error: "Les données dépassent la taille autorisée." }, 413);
  let input;
  try { input = JSON.parse(rawBody); }
  catch { return response(request, { error: "Le corps de la requête n’est pas un JSON valide." }, 400); }
  if (!input || typeof input.version !== "string" || !validData(input.data)) return response(request, { error: "Données invalides ou version distante manquante." }, 400);

  try {
    const current = await readFile(env.GITHUB_TOKEN);
    if (current.version !== input.version) return response(request, { error: "conflict", message: "Le fichier GitHub a été modifié depuis la dernière lecture.", current }, 409);
    const result = await fetch(fileUrl(), {
      method: "PUT",
      headers: { ...githubHeaders(env.GITHUB_TOKEN), "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Synchronise les réservations du réveillon",
        content: encodeContent(JSON.stringify(input.data, null, 2) + "\n"),
        sha: current.version
      })
    });
    if (result.status === 409 || result.status === 422) {
      const latest = await readFile(env.GITHUB_TOKEN);
      if (latest.version !== current.version) return response(request, { error: "conflict", message: "Une modification GitHub est arrivée en même temps.", current: latest }, 409);
      return response(request, { error: "GitHub a refusé l’écriture. Vérifiez les droits de contenu du jeton." }, 502);
    }
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) return response(request, { error: "GitHub a refusé l’écriture. Vérifiez que le jeton autorise l’écriture du contenu du dépôt." }, 502);
      return response(request, { error: `Échec de l’enregistrement sur GitHub (HTTP ${result.status}).` }, 502);
    }
    const saved = await result.json();
    return response(request, { data: input.data, version: saved.content.sha, updatedAt: saved.commit?.committer?.date || new Date().toISOString() });
  } catch (error) {
    return response(request, { error: error instanceof Error ? error.message : "Erreur d’enregistrement des réservations." }, 500);
  }
}
