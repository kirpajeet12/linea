// DWG opening via LibreDWG (GPL-3.0) compiled to WebAssembly by the mlightcad project.
// The ~8 MB reader loads on first use only, then converts DWG -> DXF in the browser,
// and Linea's own DXF reader takes it from there. Nothing is uploaded anywhere.
const VERSION = "0.9.10";
const CDN = `https://cdn.jsdelivr.net/npm/@mlightcad/libredwg-web@${VERSION}/wasm/`;

let modP: Promise<any> | null = null;
function load(): Promise<any> {
  if (!modP) {
    // A copy shipped next to the app (desktop build) wins; otherwise the public CDN.
    const base = (globalThis as any).LINEA_LIBREDWG_BASE ?? CDN;
    modP = import(/* @vite-ignore */ base + "libredwg-web.js")
      .then((m) => (m.default ?? m.createModule)({ locateFile: (f: string) => base + f }))
      .catch((e) => { modP = null; throw new Error(`could not load the DWG reader (${e?.message ?? e}). Check your internet connection.`); });
  }
  return modP;
}

/** Convert DWG bytes to DXF text. */
export async function openDWG(bytes: ArrayBuffer): Promise<string> {
  // LibreDWG is C code: keep obviously hostile inputs away from it.
  if (bytes.byteLength < 128) throw new Error("this DWG file is empty or cut short");
  if (bytes.byteLength > 256 * 1024 * 1024) throw new Error("this DWG file is larger than 256 MB, which Linea can't open yet");
  const head = new TextDecoder().decode(new Uint8Array(bytes, 0, 6));
  if (!/^AC10\d\d$/.test(head)) throw new Error("this doesn't look like a DWG file");
  const m = await load();
  const inp = "/linea-in.dwg", out = "/linea-out.dxf";
  m.FS.writeFile(inp, new Uint8Array(bytes));
  try {
    const err = m.dwg_write_dxf(inp, out);
    let data: Uint8Array | null = null; try { data = m.FS.readFile(out); } catch { /* no output */ }
    if (!data || !data.length) throw new Error(`LibreDWG could not convert this ${head} file (code ${err})`);
    // LibreDWG reports recoverable issues with a non-zero code but still writes usable DXF.
    return new TextDecoder("utf-8").decode(data);
  } finally {
    for (const f of [inp, out]) try { m.FS.unlink(f); } catch { /* already gone */ }
  }
}
