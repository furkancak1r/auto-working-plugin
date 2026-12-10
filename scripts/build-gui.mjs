// The GUI part ships as one prebuilt CommonJS file (the host loads
// ./gui-experimental from a single .cjs entry; the source in src/gui.cjs has
// no imports beyond host-provided modules, so the "bundle" is a copy).
// Run via `npm run build` (also chained into `npm test`).
import { copyFileSync, mkdirSync } from "node:fs"

mkdirSync(new URL("../dist", import.meta.url), { recursive: true })
copyFileSync(new URL("../src/gui.cjs", import.meta.url), new URL("../dist/gui-experimental.cjs", import.meta.url))
console.log("dist/gui-experimental.cjs built from src/gui.cjs")
