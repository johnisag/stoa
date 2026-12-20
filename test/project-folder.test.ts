import { describe, expect, it } from "vitest";
import { findProjectForDirectory } from "@/lib/project-folder";

const project = (
  id: string,
  working_directory: string,
  is_uncategorized = false
) => ({ id, working_directory, is_uncategorized });

describe("findProjectForDirectory", () => {
  const projects = [
    project("uncategorized", "~", true),
    project("alpha", "/work/alpha"),
    project("alpha-api", "/work/alpha/api"),
    project("alpha-two", "/work/alpha-two"),
  ];
  const find = (dir: string) =>
    findProjectForDirectory(dir, projects)?.id ?? null;

  it("returns the project whose folder is the directory", () => {
    expect(find("/work/alpha")).toBe("alpha");
    expect(find("/work/alpha/")).toBe("alpha");
  });

  it("returns the project whose folder contains the directory", () => {
    expect(find("/work/alpha/lib")).toBe("alpha");
    expect(find("/work/alpha-two/lib/src")).toBe("alpha-two");
  });

  it("prefers the deepest project when projects nest", () => {
    expect(find("/work/alpha/api")).toBe("alpha-api");
    expect(find("/work/alpha/api/src")).toBe("alpha-api");
  });

  it("does not match a sibling that only shares a prefix", () => {
    expect(find("/work/alphabetic")).toBeNull();
    expect(find("/work")).toBeNull();
  });

  it("leaves a path with .. segments to the server", () => {
    // Resolves outside alpha: binding alpha here would be rejected later.
    expect(find("/work/alpha/../elsewhere")).toBeNull();
    // A harmless "." segment is fine.
    expect(find("/work/alpha/./lib")).toBe("alpha");
  });

  it("ignores the Uncategorized placeholder", () => {
    expect(find("~")).toBeNull();
  });

  it("returns null for a folder no project holds, or no directory", () => {
    expect(find("/elsewhere/repo")).toBeNull();
    expect(find("")).toBeNull();
    expect(findProjectForDirectory("/work/alpha", [])).toBeNull();
  });

  it("reads separators, a trailing slash and drive case alike on Windows paths", () => {
    const windows = [
      project("stoa", "C:\\My-Projects\\stoa-clean"),
      project("other", "c:/my-projects/stoa-clean-other"),
    ];
    const id = (dir: string) =>
      findProjectForDirectory(dir, windows)?.id ?? null;

    expect(id("C:\\my-projects\\stoa-clean")).toBe("stoa");
    expect(id("c:\\MY-PROJECTS\\stoa-clean\\app\\")).toBe("stoa");
    expect(id("C:/My-Projects/stoa-clean/app/api")).toBe("stoa");
    expect(id("C:\\my-projects\\stoa-clean-other\\lib")).toBe("other");
    expect(id("C:\\my-projects\\stoa")).toBeNull();
  });

  it("keeps case on POSIX paths", () => {
    expect(find("/work/Alpha")).toBeNull();
    expect(find("/Work/alpha")).toBeNull();
  });

  it("expands a leading ~ against the given home directory", () => {
    const windows = [
      project("stoa", "C:\\Users\\ada\\projects\\stoa-clean"),
      project("other", "D:\\repos\\other"),
    ];
    const id = (dir: string, homeDir?: string | null) =>
      findProjectForDirectory(dir, windows, homeDir)?.id ?? null;

    expect(id("~/projects/stoa-clean/app", "C:\\Users\\ada")).toBe("stoa");
    expect(id("~\\projects\\stoa-clean", "C:\\Users\\ada")).toBe("stoa");
    // With no home directory a ~ path cannot reach an absolute folder.
    expect(id("~/projects/stoa-clean")).toBeNull();
    expect(id("~/projects/stoa-clean", null)).toBeNull();
    expect(id("~", "C:\\Users\\ada")).toBeNull();
  });

  it("reads a ~ path without case when the home folder is a Windows drive", () => {
    const tilde = [project("stoa", "~/projects/stoa-clean")];
    const id = (dir: string, homeDir?: string | null) =>
      findProjectForDirectory(dir, tilde, homeDir)?.id ?? null;

    expect(id("~/Projects/Stoa-Clean/app", "C:\\Users\\ada")).toBe("stoa");
    expect(id("~\\projects\\stoa-clean", "C:\\Users\\ada")).toBe("stoa");
    // With a POSIX home the comparison stays case-sensitive.
    expect(id("~/Projects/stoa-clean/app", "/home/ada")).toBeNull();
    expect(id("~/projects/stoa-clean/app", "/home/ada")).toBe("stoa");
  });

  it("returns the project objects it was given", () => {
    expect(findProjectForDirectory("/work/alpha", projects)).toBe(projects[1]);
  });
});
