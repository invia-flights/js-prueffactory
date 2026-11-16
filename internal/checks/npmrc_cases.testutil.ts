// The shared table of .npmrc cases (spec 25, ticket 05). The tool has one
// parser (`parseNpmrc` of internal/redact/npmrc.ts). The registry helper that
// runs in the container (internal/checks/js/registry-data.js) cannot import
// it and reads the same text with its own code. Both are tested against this
// table, so they cannot drift apart without a case that names the difference:
// npmrc_table.test.ts runs it against the tool, registry_script.test.ts runs
// it against the helper.
//
// Every secret here is invented. A test that compares against a case reports
// the name of the case and never prints a value of it.

/** NpmrcCase is one .npmrc text and what each side must read from it. */
export interface NpmrcCase {
  /** name says what the case is about; a failed comparison names it. */
  name: string;
  /**
   * npmrc is the text of the file. `{{ORIGIN}}` stands for the origin of the
   * registry (`http://host:port`) and `{{HOST}}` for its `host:port`: the
   * helper test puts the address of a local stand-in registry there, the
   * parser test a fixed invented one.
   */
  npmrc: string;
  /**
   * settings is what the parser reads: the value of each key once the whole
   * text is read, a later line replacing an earlier one with the same key, or
   * null for a key that has no line. A `${NAME}` stays as written.
   */
  settings: Readonly<Record<string, string | null>>;
  /** secrets is every value that the redaction must register for the text. */
  secrets: readonly string[];
  /**
   * helper is what the registry helper does for a package of the text: the
   * request it sends to the registry of `{{ORIGIN}}`.
   */
  helper: {
    /** ask is the package it asks about. */
    ask: string;
    /** path is the path of the request, with the registry's own path in front. */
    path: string;
    /** authorization is the header of the request, "" for none. */
    authorization: string;
  };
}

/** parserOrigin is the registry that the parser test fills in. */
export const parserOrigin = "http://npm.example.test:4873";

/** fillNpmrc puts the origin and the host of a registry into a text of a case. */
export function fillNpmrc(text: string, origin: string): string {
  return text
    .replaceAll("{{ORIGIN}}", origin)
    .replaceAll("{{HOST}}", origin.slice("http://".length));
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/** basic is the Authorization header that carries user and password. */
const basic = (userAndPassword: string): string =>
  "Basic " + b64(userAndPassword);

export const npmrcCases: readonly NpmrcCase[] = [
  {
    name: "a plain registry line",
    npmrc: "registry={{ORIGIN}}/\n",
    settings: { registry: "{{ORIGIN}}/" },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "white space around the key and the value, and a CRLF line end",
    npmrc: "  registry = {{ORIGIN}}/ \r\n",
    settings: { registry: "{{ORIGIN}}/" },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "a value in double quotes",
    npmrc: 'registry="{{ORIGIN}}/"\n',
    settings: { registry: "{{ORIGIN}}/" },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "a value in single quotes",
    npmrc: "registry='{{ORIGIN}}/'\n",
    settings: { registry: "{{ORIGIN}}/" },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "comment lines are no settings",
    npmrc:
      "; registry=http://comment.example.test/\n" +
      "# @acme:registry=http://comment.example.test/\n" +
      "registry={{ORIGIN}}/\n",
    settings: { registry: "{{ORIGIN}}/", "@acme:registry": null },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "a line that is not key=value is no setting",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      "this is not a setting\n" +
      "[a-section]\n" +
      "\n",
    settings: {
      registry: "{{ORIGIN}}/",
      "this is not a setting": null,
      "[a-section]": null,
    },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
  {
    name: "a scoped registry",
    npmrc: "@acme:registry={{ORIGIN}}/\n",
    settings: { "@acme:registry": "{{ORIGIN}}/", registry: null },
    secrets: [],
    helper: { ask: "@acme/q", path: "/@acme%2fq", authorization: "" },
  },
  {
    name: "a registry with a path",
    npmrc: "registry={{ORIGIN}}/npm/virtual/\n",
    settings: { registry: "{{ORIGIN}}/npm/virtual/" },
    secrets: [],
    helper: { ask: "p", path: "/npm/virtual/p", authorization: "" },
  },
  {
    name: "a later line replaces an earlier one, as a project file does a user file",
    npmrc:
      "; the user file\n" +
      "registry={{ORIGIN}}/user/\n" +
      "; the project file\n" +
      "registry={{ORIGIN}}/project/\n",
    settings: { registry: "{{ORIGIN}}/project/" },
    secrets: [],
    helper: { ask: "p", path: "/project/p", authorization: "" },
  },
  {
    name: "a credential in the URL of the registry",
    npmrc: "registry=http://ci:sk_prod_urlpass9@{{HOST}}/\n",
    settings: { registry: "http://ci:sk_prod_urlpass9@{{HOST}}/" },
    secrets: ["sk_prod_urlpass9"],
    helper: {
      ask: "p",
      path: "/p",
      authorization: basic("ci:sk_prod_urlpass9"),
    },
  },
  {
    name: "a token bound to the host and the path of the registry",
    npmrc:
      "registry={{ORIGIN}}/npm/\n" +
      "//{{HOST}}/npm/:_authToken=sk_prod_pathtoken77\n" +
      "//{{HOST}}/other/:_authToken=sk_prod_othertoken88\n",
    settings: {
      registry: "{{ORIGIN}}/npm/",
      "//{{HOST}}/npm/:_authToken": "sk_prod_pathtoken77",
      "//{{HOST}}/other/:_authToken": "sk_prod_othertoken88",
    },
    secrets: ["sk_prod_pathtoken77", "sk_prod_othertoken88"],
    helper: {
      ask: "p",
      path: "/npm/p",
      authorization: "Bearer sk_prod_pathtoken77",
    },
  },
  {
    name: "a quoted token",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      '//{{HOST}}/:_authToken="sk_prod_quotedtoken5"\n',
    settings: { "//{{HOST}}/:_authToken": "sk_prod_quotedtoken5" },
    secrets: ["sk_prod_quotedtoken5"],
    helper: {
      ask: "p",
      path: "/p",
      authorization: "Bearer sk_prod_quotedtoken5",
    },
  },
  {
    // The text after " ;" is a note for npm, which sends the token alone. The
    // helper and the lockfile reader still keep the note in the value. The
    // redaction registers the token on its own as well (spec 21).
    name: "a token with a note after it",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      "//{{HOST}}/:_authToken=sk_prod_notedtoken3 ; ci token\n",
    settings: {
      "//{{HOST}}/:_authToken": "sk_prod_notedtoken3 ; ci token",
    },
    secrets: ["sk_prod_notedtoken3 ; ci token", "sk_prod_notedtoken3"],
    helper: {
      ask: "p",
      path: "/p",
      authorization: "Bearer sk_prod_notedtoken3 ; ci token",
    },
  },
  {
    name: "a user and a base64 password bound to the host",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      "//{{HOST}}/:username=ci\n" +
      `//{{HOST}}/:_password=${b64("sk_prod_passwordhalf")}\n`,
    settings: {
      "//{{HOST}}/:username": "ci",
      "//{{HOST}}/:_password": b64("sk_prod_passwordhalf"),
    },
    secrets: [b64("sk_prod_passwordhalf"), "sk_prod_passwordhalf"],
    helper: {
      ask: "p",
      path: "/p",
      authorization: basic("ci:sk_prod_passwordhalf"),
    },
  },
  {
    name: "an _auth value that holds = as its padding",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      `//{{HOST}}/:_auth=${b64("ci:sk_prod_authhalf1")}\n`,
    settings: { "//{{HOST}}/:_auth": b64("ci:sk_prod_authhalf1") },
    secrets: [
      b64("ci:sk_prod_authhalf1"),
      "ci:sk_prod_authhalf1",
      "sk_prod_authhalf1",
    ],
    helper: {
      ask: "p",
      path: "/p",
      authorization: "Basic " + b64("ci:sk_prod_authhalf1"),
    },
  },
  {
    name: "a reference to an unset variable is no credential",
    npmrc:
      "registry={{ORIGIN}}/\n" +
      "//{{HOST}}/:_authToken=${NPM_TOKEN_NOT_SET_ANYWHERE}\n",
    settings: {
      "//{{HOST}}/:_authToken": "${NPM_TOKEN_NOT_SET_ANYWHERE}",
    },
    secrets: [],
    helper: { ask: "p", path: "/p", authorization: "" },
  },
];
