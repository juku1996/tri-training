// Screenshots von der Uhr (z. B. Apple Fitness) zu einer Einheit oder einem freien Training.
// Die App liest den Text direkt im Browser (Tesseract, nichts verlässt das Gerät außer Bild und Text),
// speichert das Bild privat (Speicher „screens“, Ordner = eigene user_id) und den Text in workout_screens.
// Claude wertet beim stündlichen Check aus, trägt fehlende Werte ein und schreibt eine kurze Analyse.

const Screens = (() => {
  const TESS = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
  const MAX = 6;
  let tessPromise = null;
  let notes = {};          // key → { n, status, note }  (session: ws|sid, workout: w<id>)

  const keyS = (ws, sid) => ws + "|" + sid;
  const keyW = (id) => "w" + id;

  function loadTess() {
    if (window.Tesseract) return Promise.resolve();
    if (!tessPromise) tessPromise = new Promise((ok, fail) => {
      const s = document.createElement("script"); s.src = TESS; s.onload = ok; s.onerror = () => { tessPromise = null; fail(new Error("Texterkennung konnte nicht geladen werden.")); };
      document.head.append(s);
    });
    return tessPromise;
  }

  function loadImage(file) {
    return new Promise((ok, fail) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => ok({ img, url });
      img.onerror = () => { URL.revokeObjectURL(url); fail(new Error("Bild konnte nicht gelesen werden.")); };
      img.src = url;
    });
  }

  // Bild verkleinert als JPEG (zum Speichern) und als Schwarz-auf-Weiß-Fassung für die Texterkennung.
  // Apple Fitness zeigt Werte in kräftigen Farben auf Schwarz (Kalorien pink, Puls rot …): darum
  // zählt bei dunklem Hintergrund der hellste Farbkanal, nicht die Helligkeit – sonst gehen farbige Zahlen verloren.
  function prepare(img) {
    const scale = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    c.getContext("2d").drawImage(img, 0, 0, w, h);
    const jpeg = new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.75));

    const up = img.naturalWidth < 1000 ? 2 : 1;          // kleine Bilder vergrößern
    const o = document.createElement("canvas"); o.width = img.naturalWidth * up; o.height = img.naturalHeight * up;
    const x = o.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(img, 0, 0, o.width, o.height);
    const d = x.getImageData(0, 0, o.width, o.height), p = d.data;
    let sum = 0;
    for (let i = 0; i < p.length; i += 4) sum += 0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2];
    const dark = sum / (p.length / 4) < 110;
    for (let i = 0; i < p.length; i += 4) {
      const mx = Math.max(p[i], p[i + 1], p[i + 2]), mn = Math.min(p[i], p[i + 1], p[i + 2]);
      const ink = dark ? mx > 85 : mn < 150;               // Schrift (egal welche Farbe) → schwarz, Rest → weiß
      p[i] = p[i + 1] = p[i + 2] = ink ? 0 : 255;
    }
    x.putImageData(d, 0, 0);
    return { jpeg, ocr: o, raw: c };
  }

  // Notizen/Status vorhandener Screenshots laden (für Plan und Formulare)
  async function load() {
    notes = {};
    if (!me) return;
    const { data } = await db.from("workout_screens").select("target_kind, week_start, session_id, workout_id, status, claude_note, created_at")
      .eq("user_id", me.id).order("created_at");
    (data || []).forEach((r) => {
      const k = r.target_kind === "session" ? keyS(r.week_start, r.session_id) : keyW(r.workout_id);
      const e = notes[k] || (notes[k] = { n: 0, status: "ausgewertet", note: null });
      e.n++;
      if (r.status === "neu") e.status = "neu";
      else if (r.status === "unlesbar" && e.status !== "neu") e.status = "unlesbar";
      if (r.claude_note) e.note = r.claude_note;
    });
  }
  const forSession = (ws, sid) => notes[keyS(ws, sid)] || null;
  const forWorkout = (id) => notes[keyW(id)] || null;

  // Zeile „📷 2 Screenshots · …“ mit Claudes Auswertung
  function infoLine(e) {
    if (!e) return null;
    const box = document.createElement("div"); box.className = "scr-info";
    const h = document.createElement("div"); h.className = "scr-head";
    h.textContent = "📷 " + e.n + (e.n === 1 ? " Screenshot" : " Screenshots") + " · " +
      (e.status === "neu" ? "Claude wertet sie beim nächsten Check aus (8–23 Uhr)" : e.status === "unlesbar" ? "nicht lesbar – bitte Werte eintippen" : "ausgewertet ✓");
    box.append(h);
    if (e.note && e.status !== "neu") { const n = document.createElement("p"); n.className = "scr-note"; n.textContent = e.note; box.append(n); }
    return box;
  }

  // Auswahl in einem Formular. target: { kind: 'session', week_start, session_id } oder { kind: 'workout', workout_id } (bei neuen Trainings später)
  function mount(box, target) {
    box.innerHTML = ""; box.className = "scr-box";
    const pending = [];   // { blob, text, url }
    let busy = false;
    const existing = target && (target.kind === "session" ? forSession(target.week_start, target.session_id) : target.workout_id ? forWorkout(target.workout_id) : null);
    const info = infoLine(existing); if (info) box.append(info);

    const input = document.createElement("input"); input.type = "file"; input.accept = "image/*"; input.multiple = true; input.hidden = true;
    const btn = document.createElement("button"); btn.type = "button"; btn.className = "secondary scr-btn";
    btn.textContent = "📷 Screenshots von der Uhr hinzufügen";
    const thumbs = document.createElement("div"); thumbs.className = "scr-thumbs";
    const msg = document.createElement("div"); msg.className = "hint scr-msg";
    msg.textContent = "z. B. Zusammenfassung, Rundenzeiten, Herzfrequenz. Claude liest die Werte aus und trägt sie ein.";
    btn.addEventListener("click", () => input.click());
    input.addEventListener("change", async () => {
      const files = [...input.files].slice(0, MAX - pending.length);
      input.value = "";
      if (!files.length) return;
      busy = true; btn.disabled = true;
      try {
        msg.textContent = "Texterkennung wird geladen …";
        await loadTess();
        const worker = await Tesseract.createWorker("deu");
        for (let i = 0; i < files.length; i++) {
          msg.textContent = "Text wird erkannt … (" + (i + 1) + "/" + files.length + ") – das dauert ein paar Sekunden";
          const { img, url } = await loadImage(files[i]);
          const { jpeg, ocr, raw } = prepare(img);
          // zweimal lesen: aufbereitet (farbige Zahlen) und im Original – Claude bekommt beides
          let t1 = "", t2 = "";
          try { t1 = (await worker.recognize(ocr)).data.text || ""; } catch (e) { t1 = ""; }
          try { t2 = (await worker.recognize(raw)).data.text || ""; } catch (e) { t2 = ""; }
          const text = t1.trim() + (t2.trim() ? "\n--- zweite Lesung (Original) ---\n" + t2.trim() : "");
          pending.push({ blob: await jpeg, text: text.trim().slice(0, 20000), url });
          const t = document.createElement("img"); t.src = url; t.alt = "Screenshot " + pending.length; thumbs.append(t);
        }
        await worker.terminate();
        const empty = pending.filter((p) => p.text.length < 10).length;
        msg.textContent = pending.length + (pending.length === 1 ? " Screenshot" : " Screenshots") + " bereit – wird beim Speichern hochgeladen." +
          (empty ? " Bei " + empty + " wurde kaum Text erkannt." : "");
      } catch (e) {
        msg.textContent = (e && e.message) || "Das hat nicht geklappt.";
      }
      busy = false; btn.disabled = pending.length >= MAX;
    });
    box.append(btn, input, thumbs, msg);

    return {
      count: () => pending.length,
      busy: () => busy,
      async commit(t) {
        t = t || target;
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          const path = me.id + "/" + Date.now() + "-" + i + ".jpg";
          const up = await db.storage.from("screens").upload(path, p.blob, { contentType: "image/jpeg", upsert: false });
          const row = { user_id: me.id, target_kind: t.kind, image_path: up.error ? null : path, ocr_text: p.text || null };
          if (t.kind === "session") { row.week_start = t.week_start; row.session_id = t.session_id; } else row.workout_id = t.workout_id;
          const { error } = await db.from("workout_screens").insert(row);
          if (error) return error;
          URL.revokeObjectURL(p.url);
        }
        pending.length = 0;
        await load();
        return null;
      }
    };
  }

  return { load, mount, forSession, forWorkout, infoLine };
})();
