import { type Image, imageRef, imageString, record } from "./toolset.ts";

// Node image variants.
export const VariantDebian = "debian";
export const VariantAlpine = "alpine";

// DefaultNodeMajor is the Node major used when a package declares none.
export const DefaultNodeMajor = 24;

// nodeImages holds the Node images per supported major and variant, keyed
// "<major>/<variant>". Digests were taken from the official Docker Hub index on
// 2026-10-26. `node dev/toolsetupdate/main.ts` refreshes them.
const nodeImages = new Map<string, Image>([
  [
    "22/debian",
    {
      repo: "node",
      tag: "22.23.4",
      digest:
        "sha256:63538dfe497cc29dfafdda25ada09b46db68a3f4cc205abf1f5d6bf0913f3384",
    },
  ],
  [
    "22/alpine",
    {
      repo: "node",
      tag: "22.23.4-alpine",
      digest:
        "sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914",
    },
  ],
  [
    "24/debian",
    {
      repo: "node",
      tag: "24.22.1",
      digest:
        "sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a",
    },
  ],
  [
    "24/alpine",
    {
      repo: "node",
      tag: "24.22.1-alpine",
      digest:
        "sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53",
    },
  ],
  [
    "26/debian",
    {
      repo: "node",
      tag: "26.12.1",
      digest:
        "sha256:a98e6fda54fdbb22d4238054cca9a2a113bcd1191c09193a535aae22f400aa8e",
    },
  ],
  [
    "26/alpine",
    {
      repo: "node",
      tag: "26.12.1-alpine",
      digest:
        "sha256:40cd011b55415bc894e45b02fdd5a5dfde056921b7d23a64c74f80497af48797",
    },
  ],
]);

// SupportedNodeMajors lists the Node majors the tool runs projects on, lowest
// first. Node 26 joins on 2026-10-28, when it becomes LTS.
export const SupportedNodeMajors: readonly number[] = [22, 24, 26];

// NodeNames is the one table of the names that stand for a Node major: the
// tags `lts`, `current` and `latest` of the Docker image, and the codename of
// every LTS line. `FROM node:<name>`, `.nvmrc` and `.node-version` read it
// (`lts/<codename>` and `lts/*` of nvm, and `node` and `stable`, which nvm
// takes for the current release, name the same entries). A name of a line
// older than the supported majors is understood and stays unsupported.
//
// When a Node release moves `lts`, `current` or `latest`, or a new LTS line
// gets its codename, the entries move here with the pinned images above
// (nodenames.test.ts fails for a name that stands for a major the toolset
// does not pin). Node 26 is the current release and, from 2026-10-28, the
// newest LTS line; its codename is not in the table until the Node project
// has published it.
export const NodeNames: ReadonlyMap<string, number> = new Map([
  ["lts", 26],
  ["current", 26],
  ["latest", 26],
  ["argon", 4],
  ["boron", 6],
  ["carbon", 8],
  ["dubnium", 10],
  ["erbium", 12],
  ["fermium", 14],
  ["gallium", 16],
  ["hydrogen", 18],
  ["iron", 20],
  ["jod", 22],
  ["krypton", 24],
]);

// nodeMajorOfName returns the major a name of NodeNames stands for, in any
// case, or undefined.
export function nodeMajorOfName(name: string): number | undefined {
  return NodeNames.get(name.toLowerCase());
}

// nodeMajorOfCodename is nodeMajorOfName for the codename of an LTS line only:
// `lts`, `current` and `latest` are tags and no codenames.
export function nodeMajorOfCodename(name: string): number | undefined {
  const n = name.toLowerCase();
  return n === "lts" || n === "current" || n === "latest"
    ? undefined
    : NodeNames.get(n);
}

for (const [key, img] of nodeImages) {
  record("node/" + key, imageString(img));
}

// nodeVersion returns the exact Node version, such as "24.22.1", of the pinned
// image of a major and variant, or undefined. The variant suffix of the tag is
// not part of it.
export function nodeVersion(
  major: number,
  variant: string,
): string | undefined {
  const img = nodeImage(major, variant);
  return img?.tag.split("-")[0];
}

// nodeImage returns the pinned Node image of a major and variant, or undefined.
export function nodeImage(major: number, variant: string): Image | undefined {
  return nodeImages.get(`${String(major)}/${variant}`);
}

// defaultNodeImageRef is the pinned Node image (repository@digest) of the
// toolset's own work: it installs the toolset, and the tools that read the
// project run on it.
export function defaultNodeImageRef(): string {
  const img = nodeImage(DefaultNodeMajor, VariantDebian);
  if (img === undefined) {
    throw new Error("the toolset has no default Node image");
  }
  return imageRef(img);
}
