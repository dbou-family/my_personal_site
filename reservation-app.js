(() => {
  const categories = [
    { icon: "🍾", title: "Boissons", items: ["Punch de Noël", "Vin blanc", "Vin rouge", "Champagne", "Bière", "Boisson pour enfant"] },
    { icon: "🥂", title: "Apéritif", items: ["Toast", "Pain d'épices", "Foie gras", "Confit d'oignon", "Feuilletés divers et variés", "Bouchée d'escargot", "Œuf de lumpe", "Monster Munch", "Apéricube"] },
    { icon: "🍲", title: "Entrées", items: ["Cassolette veloutée potimarron au cognac", "Saumon"] },
    { icon: "🍽️", title: "Plats", items: ["Filet mignon sauce morille", "Gratin dauphinois"] },
    { icon: "🧀", title: "Fromage", items: ["Plateau de fromage"] },
    { icon: "🍰", title: "Desserts", items: ["Bûche glacée", "Salade de fruits au rhum"] }
  ];
  const standardItems = categories.flatMap(category => category.items);
  const guests = Array.from(document.getElementById("guest").options).map(option => option.value).filter(Boolean);
  const guestSelect = document.getElementById("guest");
  const menu = document.getElementById("menu");
  const message = document.getElementById("message");
  const progressText = document.getElementById("progress-text");
  const progressFill = document.getElementById("progress-fill");
  const syncStatus = document.getElementById("backup-status");
  const syncButton = document.getElementById("finish");
  const storageKey = "reveillon-2027-reservations-v1";
  const apiUrl = "https://my-personal-site.dbou-family.workers.dev/api/reservations";
  const reservations = Object.create(null);
  const notes = Object.create(null);
  const drafts = Object.create(null);
  const customItems = [];
  const pending = new Map();
  let version = null;
  let syncing = false;
  let syncAgain = false;
  let debounceTimer = null;
  let noticeTimer = null;
  let lastUpdatedAt = null;

  function showMessage(text) {
    message.textContent = text;
    message.classList.add("visible");
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => message.classList.remove("visible"), 3500);
  }

  function setSyncStatus(state, text) {
    syncStatus.dataset.state = state;
    syncStatus.textContent = text;
  }

  function timeLabel(value) {
    const date = value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "à l’instant";
  }

  function connectedStatus(prefix = "Connecté") {
    setSyncStatus("connected", `${prefix} · dernière mise à jour ${timeLabel(lastUpdatedAt)}`);
  }

  function snapshot() {
    return { version: 1, reservations: { ...reservations }, notes: { ...notes }, customItems: [...customItems] };
  }

  function saveLocally() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ ...snapshot(), pending: Object.fromEntries(pending), lastUpdatedAt }));
    } catch {
      setSyncStatus("error", "La sauvegarde locale est indisponible. Gardez cette page ouverte pendant la synchronisation.");
    }
  }

  function validData(data) {
    return data && data.version === 1 && data.reservations && typeof data.reservations === "object" && !Array.isArray(data.reservations) && data.notes && typeof data.notes === "object" && !Array.isArray(data.notes) && Array.isArray(data.customItems);
  }

  function replaceState(data) {
    if (!validData(data)) throw new Error("Le service a renvoyé un fichier de réservations invalide.");
    for (const dish of Object.keys(reservations)) delete reservations[dish];
    for (const dish of Object.keys(notes)) delete notes[dish];
    customItems.splice(0, customItems.length, ...[...new Set(data.customItems.filter(item => typeof item === "string" && item.trim() && item.length <= 80))]);
    const validDishes = new Set([...standardItems, ...customItems]);
    for (const [dish, guest] of Object.entries(data.reservations)) {
      if (validDishes.has(dish) && guests.includes(guest)) reservations[dish] = guest;
    }
    for (const [dish, note] of Object.entries(data.notes)) {
      if (validDishes.has(dish) && typeof note === "string") notes[dish] = note.slice(0, 500);
    }
  }

  function applyChanges(data, changes) {
    const next = {
      version: 1,
      reservations: { ...data.reservations },
      notes: { ...data.notes },
      customItems: [...data.customItems]
    };
    for (const [dish, record] of changes) {
      if (record === null) {
        delete next.reservations[dish];
        delete next.notes[dish];
        continue;
      }
      next.reservations[dish] = record.guest;
      if (record.note) next.notes[dish] = record.note;
      else delete next.notes[dish];
      if (!standardItems.includes(dish) && !next.customItems.includes(dish)) next.customItems.push(dish);
    }
    return next;
  }

  function overlayPending() {
    for (const [dish, record] of pending) {
      if (record === null) {
        delete reservations[dish];
        delete notes[dish];
      } else {
        reservations[dish] = record.guest;
        notes[dish] = record.note || "";
        if (!standardItems.includes(dish) && !customItems.includes(dish)) customItems.push(dish);
      }
    }
  }

  function persistAndQueue() {
    saveLocally();
    if (!syncing) setSyncStatus("connecting", "Modifications en attente de synchronisation…");
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => syncNow(), 700);
  }

  async function apiRequest(method, body) {
    let response;
    try {
      response = await fetch(apiUrl, {
        method,
        cache: "no-store",
        headers: method === "PUT" ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
    } catch {
      throw new Error("Connexion au service impossible. Vérifiez le réseau et l’adresse du Worker Cloudflare.");
    }
    let payload;
    try { payload = await response.json(); }
    catch { throw new Error("Le service Cloudflare a renvoyé une réponse illisible."); }
    return { response, payload };
  }

  function sameRecord(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  async function syncNow() {
    clearTimeout(debounceTimer);
    if (syncing) {
      syncAgain = true;
      return;
    }
    syncing = true;
    syncButton.disabled = true;
    setSyncStatus("connecting", "Synchronisation avec GitHub…");
    try {
      let completed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        const { response: readResponse, payload: remote } = await apiRequest("GET");
        if (!readResponse.ok) throw new Error(remote.error || `Lecture impossible (HTTP ${readResponse.status}).`);
        if (typeof remote.version !== "string") throw new Error("Le service n’a pas renvoyé la version GitHub du fichier.");
        version = remote.version;
        const remoteData = remote.data;
        if (!validData(remoteData)) throw new Error("Le fichier GitHub des réservations est invalide.");
        lastUpdatedAt = remote.updatedAt || new Date().toISOString();

        if (pending.size === 0) {
          replaceState(remoteData);
          saveLocally();
          render();
          connectedStatus();
          completed = true;
          break;
        }

        const batch = new Map(pending);
        const merged = applyChanges(remoteData, batch);
        const { response: writeResponse, payload: written } = await apiRequest("PUT", { version, data: merged });
        if (writeResponse.status === 409) {
          setSyncStatus("connecting", "Une mise à jour simultanée a été détectée. Nouvelle tentative…");
          continue;
        }
        if (!writeResponse.ok) throw new Error(written.error || `Enregistrement impossible (HTTP ${writeResponse.status}).`);
        if (typeof written.version !== "string" || !validData(written.data)) throw new Error("GitHub a enregistré les données, mais la réponse de confirmation est invalide.");
        version = written.version;
        lastUpdatedAt = written.updatedAt || new Date().toISOString();
        replaceState(written.data);
        for (const [dish, record] of batch) {
          if (pending.has(dish) && sameRecord(pending.get(dish), record)) pending.delete(dish);
        }
        overlayPending();
        saveLocally();
        render();
        connectedStatus(pending.size ? "Synchronisé" : "Enregistré sur GitHub");
        completed = pending.size === 0;
        if (completed) break;
      }
      if (!completed) throw new Error("Le fichier change souvent sur GitHub. Réessayez dans quelques secondes.");
    } catch (error) {
      setSyncStatus("error", error instanceof Error ? error.message : "La synchronisation a échoué.");
    } finally {
      syncing = false;
      syncButton.disabled = false;
      if (syncAgain) {
        syncAgain = false;
        syncNow();
      }
    }
  }

  function updateProgress() {
    const total = standardItems.length + customItems.length;
    const count = Object.keys(reservations).length;
    progressText.textContent = `${count} / ${total}`;
    progressFill.style.width = `${Math.round((count / total) * 100)}%`;
  }

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function renderDish(ul, dish, current) {
    const owner = reservations[dish];
    const isMine = owner === current && current !== "";
    const li = el("li");
    if (owner) li.classList.add("reserved");
    const content = el("div", "", "dish-content");
    content.append(el("span", dish, "dish-name"));
    if (owner && notes[dish]) content.append(el("p", `💬 ${notes[dish]}`, "dish-note"));

    if (!owner || isMine) {
      const editor = el("details", "", "note-editor");
      editor.append(el("summary", isMine ? "Modifier mon message" : "Ajouter un message (facultatif)"));
      const input = el("textarea");
      input.rows = 2;
      input.maxLength = 500;
      input.placeholder = "Ex. : fait maison, sans alcool…";
      input.setAttribute("aria-label", "Message pour " + dish);
      input.value = isMine ? (notes[dish] || "") : (drafts[dish] || "");
      input.addEventListener("input", () => { drafts[dish] = input.value; });
      editor.append(input);
      if (isMine) {
        const saveNote = el("button", "Enregistrer le message");
        saveNote.type = "button";
        saveNote.addEventListener("click", () => {
          notes[dish] = input.value.trim();
          pending.set(dish, { guest: owner, note: notes[dish] });
          delete drafts[dish];
          persistAndQueue();
          showMessage("Message modifié");
          render();
        });
        editor.append(saveNote);
      }
      content.append(editor);
    }

    const status = el("span", owner ? `✓ Réservé par ${owner}` : "Disponible", "status" + (owner ? " taken" : ""));
    const action = el("button", owner ? (isMine ? "Annuler" : "Pris") : "Réserver");
    action.type = "button";
    if (!owner) {
      action.disabled = !current;
      action.addEventListener("click", () => {
        if (!current) return;
        reservations[dish] = current;
        notes[dish] = (drafts[dish] || "").trim();
        pending.set(dish, { guest: current, note: notes[dish] });
        delete drafts[dish];
        persistAndQueue();
        showMessage(`🎉 ${current} apporte : ${dish}`);
        render();
      });
    } else if (isMine) {
      action.className = "secondary";
      action.addEventListener("click", () => {
        delete reservations[dish];
        delete notes[dish];
        delete drafts[dish];
        pending.set(dish, null);
        persistAndQueue();
        showMessage("Réservation annulée : " + dish);
        render();
      });
    } else action.disabled = true;

    const right = el("div", "", "right-group");
    right.append(status, action);
    li.append(content, right);
    ul.append(li);
  }

  function render() {
    const current = guestSelect.value;
    menu.replaceChildren();
    for (const category of [...categories, { icon: "🎁", title: "Autres idées", items: customItems }]) {
      const section = el("section", "", "category-section");
      section.append(el("h2", `${category.icon} ${category.title}`));
      const ul = document.createElement("ul");
      category.items.forEach(dish => renderDish(ul, dish, current));
      section.append(ul);
      if (category.title === "Autres idées") {
        const form = document.createElement("form");
        form.className = "custom-form";
        const itemLabel = el("label", "Vous apportez autre chose ?");
        const item = el("input");
        item.required = true;
        item.maxLength = 80;
        item.placeholder = "Nom du plat, de la boisson…";
        itemLabel.append(item);
        const noteLabel = el("label", "Message facultatif");
        const note = el("textarea");
        note.rows = 2;
        note.maxLength = 500;
        note.placeholder = "Un petit détail pour les invités…";
        noteLabel.append(note);
        const submit = el("button", "Ajouter et réserver");
        submit.type = "submit";
        submit.disabled = !current;
        const hint = el("p", current ? "Votre proposition sera ajoutée à la liste." : "Sélectionnez votre nom en haut pour ajouter une proposition.", "notice");
        form.append(itemLabel, noteLabel, submit, hint);
        form.addEventListener("submit", event => {
          event.preventDefault();
          const value = item.value.trim();
          if (!current || !value) return;
          if ([...standardItems, ...customItems].some(existing => existing.toLocaleLowerCase("fr") === value.toLocaleLowerCase("fr"))) {
            showMessage("Cet élément est déjà dans la liste.");
            return;
          }
          customItems.push(value);
          reservations[value] = current;
          notes[value] = note.value.trim();
          pending.set(value, { guest: current, note: notes[value] });
          persistAndQueue();
          showMessage("🎉 Proposition ajoutée : " + value);
          render();
        });
        section.append(form);
      }
      menu.append(section);
    }
    updateProgress();
  }

  function loadLocal() {
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) return;
      const data = JSON.parse(saved);
      replaceState(data);
      lastUpdatedAt = data.lastUpdatedAt || null;
      if (data.pending && typeof data.pending === "object") {
        for (const [dish, record] of Object.entries(data.pending)) {
          if (record === null) pending.set(dish, null);
          else if (record && typeof record === "object" && guests.includes(record.guest)) pending.set(dish, { guest: record.guest, note: typeof record.note === "string" ? record.note.slice(0, 500) : "" });
        }
      } else if (Array.isArray(data.localChanges)) {
        for (const dish of data.localChanges) pending.set(dish, reservations[dish] ? { guest: reservations[dish], note: notes[dish] || "" } : null);
      }
    } catch {
      setSyncStatus("error", "La sauvegarde locale est illisible. La page va tenter de charger GitHub.");
    }
  }

  guestSelect.addEventListener("change", render);
  syncButton.addEventListener("click", syncNow);
  window.addEventListener("beforeunload", event => {
    if (pending.size) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  loadLocal();
  render();
  syncNow();
})();
