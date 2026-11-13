// An ES module: the marker next to this file sets "type": "module", so Node
// reads the file as one.
import { basename } from "node:path";

export const label = (file) => basename(file);
