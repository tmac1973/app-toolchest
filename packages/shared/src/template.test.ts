import { describe, expect, it } from "vitest";
import { TemplateManifest } from "./template.js";

const valid = {
  id: "web",
  version: "1.0.0",
  title: "Web",
  description: "",
  stack: "Vite.",
  backend: "pocketbase",
  processes: ["pocketbase-preview", "pocketbase-live", "vite", "caddy"],
  image: "localhost/x:1.0.0",
  ports: { preview: 5173, live: 8080, agent: 7070 },
  mounts: { src: "/app/src", live: "/app/live", build: "/app/build", pb_data: "/app/pb_data", pb_data_preview: "/app/pb_data_preview" },
  contract: { files: ["package.json"], scripts: ["dev", "build"] },
  resources: { memoryMb: 512, cpus: 1 },
};
const plainMounts = { ...valid.mounts, pb_data: undefined, pb_data_preview: undefined };
const plain = { ...valid, backend: "none", processes: ["vite", "caddy"], mounts: plainMounts };

const problems = (over: object, from: object = valid) => {
  const parsed = TemplateManifest.safeParse({ ...from, ...over });
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path.join("."));
};

describe("TemplateManifest", () => {
  it("accepts a template with and without data", () => {
    expect(problems({})).toEqual([]);
    expect(problems({}, plain)).toEqual([]);
  });

  it("ties the data mounts to their backend", () => {
    const mounts = { ...plainMounts, data: "/app/data", data_preview: "/app/data_preview" };
    expect(problems({ backend: "sqlite", mounts }, plain)).toEqual([]);
    expect(problems({ backend: "sqlite" }, plain)).toEqual(["mounts", "mounts"]);
    expect(problems({ mounts }, plain)).toEqual(["mounts", "mounts"]);
  });

  it.each([
    ["an unknown backend", { backend: "mysql" }, "backend"],
    ["no stack", { stack: "" }, "stack"],
    ["a process that is not a plain name", { processes: ["vite", "caddy", "../x"] }, "processes.2"],
    ["a reserved process name", { processes: ["vite", "caddy", "job"] }, "processes.2"],
    ["the same process twice", { processes: ["vite", "vite", "caddy"] }, "processes"],
    ["no vite", { processes: ["pocketbase", "caddy"] }, "processes"],
    ["an unknown mount", { mounts: { ...valid.mounts, etc: "/etc" } }, "mounts"],
    ["a contract without package.json", { contract: { files: [], scripts: ["dev", "build"] } }, "contract"],
    ["a contract without a build script", { contract: { files: ["package.json"], scripts: ["dev"] } }, "contract"],
    ["a contract file outside the repository", { contract: { files: ["package.json", "../x"], scripts: ["dev", "build"] } }, "contract.files.1"],
    ["a missing required mount", { mounts: { ...valid.mounts, build: undefined } }, "mounts.build"],
    ["a PocketBase template without its data", { mounts: plainMounts }, "mounts"],
    ["a PocketBase template without separate preview data", { mounts: { ...valid.mounts, pb_data_preview: undefined } }, "mounts"],
    ["PocketBase data on another backend", { backend: "none" }, "mounts"],
  ])("rejects %s", (_name, over, path) => {
    expect(problems(over)).toContain(path);
  });
});
