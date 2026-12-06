import { readFileSync } from "node:fs";
import { withoutHashes } from "./name-scan-utils.mjs";

process.stdout.write(withoutHashes(readFileSync(0, "utf8")));
