// Free licence for the desktop app. In a browser (the demo, the Claude bridge page)
// there is no desktop shell and nothing is checked.
//
// First launch never blocks: Linea opens straight away and a small card offers to
// register. The free key becomes required only after GRACE_DAYS of use.
type Status = { licensed: boolean; plan?: string; site: string; message?: string };
const tauri = () => (window as any).__TAURI_INTERNALS__ as { invoke: (cmd: string, args?: object) => Promise<any> } | undefined;
const GRACE_DAYS = 14;
const FIRST_RUN = "linea.firstRun";

/** Days of use left before a key is required (0 = required now). */
export function graceLeft(now = Date.now(), store: Pick<Storage, "getItem" | "setItem"> = localStorage): number {
  let first = Number(store.getItem(FIRST_RUN));
  if (!first || first > now) { first = now; store.setItem(FIRST_RUN, String(now)); }
  return Math.max(0, GRACE_DAYS - Math.floor((now - first) / 86400000));
}

/** Tidy what was pasted: spaces, lowercase and a missing LINEA- prefix are all fine. */
export function tidyKey(input: string): string {
  let s = input.toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (s.startsWith("LINEA")) s = s.slice(5);
  s = s.replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === 20 ? `LINEA-${s.match(/.{5}/g)!.join("-")}` : input.trim();
}

export async function licenseGate(): Promise<void> {
  const t = tauri(); if (!t) return;
  let st: Status;
  try { st = await t.invoke("license_status"); } catch (e) { console.error(e); return; }
  if (st.licensed) return;
  const left = graceLeft(), blocking = left === 0;
  const box = document.createElement("div");
  box.id = "licGate"; if (!blocking) box.className = "soft";
  box.innerHTML = `<div class="lic-card">
    <h2>${blocking ? "Activate Linea" : "Register Linea (free)"}</h2>
    <p>${blocking
      ? "Linea is free. Paste the free key from the Linea website to keep using it. You only need internet this once."
      : `Linea is free to use. Get your free key on the Linea website and paste it here. You can keep working without it for ${left} more day${left === 1 ? "" : "s"}.`}</p>
    <ol class="lic-steps"><li>Click <b>Get a free key</b> and sign up with your email.</li><li>Copy the key and paste it below.</li></ol>
    <input id="licKey" placeholder="Paste your key, e.g. LINEA-AB12C-…" autocomplete="off" spellcheck="false" />
    <div class="lic-row"><button id="licGo" class="primary">Activate</button><button id="licGet">Get a free key</button>${blocking ? "" : `<span class="grow"></span><button id="licLater">Later</button>`}</div>
    <p id="licMsg" class="lic-msg"></p></div>`;
  document.body.appendChild(box);
  const input = box.querySelector<HTMLInputElement>("#licKey")!, msg = box.querySelector<HTMLElement>("#licMsg")!, go = box.querySelector<HTMLButtonElement>("#licGo")!;
  if (st.message) msg.textContent = `Your saved licence can't be used: ${st.message}.`;
  if (blocking) input.focus();
  const say = (text: string, err = false) => { msg.textContent = text; msg.classList.toggle("err", err); };
  box.querySelector("#licGet")!.addEventListener("click", () => { t.invoke("open_signup"); say("The Linea website is opening in your browser. Sign up, copy your key, then paste it here."); input.focus(); });
  // A key in the clipboard is used straight away when pasted.
  input.addEventListener("paste", () => setTimeout(() => { input.value = tidyKey(input.value); if (/^LINEA(-[0-9A-Z]{5}){4}$/.test(input.value)) activate(); }));
  let done: () => void = () => {};
  const finished = new Promise<void>((r) => (done = r));
  const activate = async () => {
    const key = tidyKey(input.value);
    if (!key) { say("Paste your key first. No key yet? Click Get a free key.", true); input.focus(); return; }
    input.value = key; go.disabled = true; say("Activating…");
    try { await t.invoke("license_activate", { key }); say("Activated. Thanks for registering!"); setTimeout(() => box.remove(), 900); done(); }
    catch (e) { say(String(e), true); go.disabled = false; }
  };
  go.addEventListener("click", activate);
  input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") activate(); });
  box.querySelector("#licLater")?.addEventListener("click", () => box.remove());
  if (blocking) return finished; // after the grace period Linea waits for a key
}
