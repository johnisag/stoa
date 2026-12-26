import { NextRequest, NextResponse } from "next/server";
import {
  getAllProjects,
  createProject,
  validateWorkingDirectory,
} from "@/lib/projects";
import { parseJsonBody } from "@/lib/api-security";

// GET /api/projects - List all registered project folders
export async function GET() {
  try {
    const projects = getAllProjects();
    return NextResponse.json({ projects });
  } catch (error) {
    console.error("Error getting projects:", error);
    return NextResponse.json(
      { error: "Failed to get projects" },
      { status: 500 }
    );
  }
}

// POST /api/projects - Register a folder as a project
export async function POST(request: NextRequest) {
  const parsed = await parseJsonBody<{
    name?: string;
    directory?: string;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const { name, directory } = parsed.data;
  const trimmedName = typeof name === "string" ? name.trim() : "";
  const trimmedDirectory =
    typeof directory === "string" ? directory.trim() : "";

  if (!trimmedName || !trimmedDirectory) {
    return NextResponse.json(
      { error: "Name and directory are required" },
      { status: 400 }
    );
  }

  if (!validateWorkingDirectory(trimmedDirectory)) {
    return NextResponse.json(
      { error: "Directory does not exist" },
      { status: 400 }
    );
  }

  try {
    const project = createProject({
      name: trimmedName,
      directory: trimmedDirectory,
    });

    return NextResponse.json({ project }, { status: 201 });
  } catch (error) {
    console.error("Error creating project:", error);
    return NextResponse.json(
      { error: "Failed to create project" },
      { status: 500 }
    );
  }
}
