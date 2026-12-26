import { NextRequest, NextResponse } from "next/server";
import {
  getProject,
  updateProject,
  deleteProject,
  validateWorkingDirectory,
} from "@/lib/projects";
import { parseJsonBody } from "@/lib/api-security";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/projects/[id] - Get a single project
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const project = getProject(id);

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    return NextResponse.json({ project });
  } catch (error) {
    console.error("Error getting project:", error);
    return NextResponse.json(
      { error: "Failed to get project" },
      { status: 500 }
    );
  }
}

// PATCH /api/projects/[id] - Rename or re-root a project (never touches session cwd)
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const parsed = await parseJsonBody<{
    name?: string;
    directory?: string;
  }>(request);
  if (!parsed.ok) return parsed.response;

  try {
    const { id } = await params;
    const { name, directory } = parsed.data;

    if (name !== undefined && (typeof name !== "string" || !name.trim())) {
      return NextResponse.json(
        { error: "Project name cannot be empty" },
        { status: 400 }
      );
    }

    if (directory !== undefined) {
      if (
        typeof directory !== "string" ||
        !validateWorkingDirectory(directory)
      ) {
        return NextResponse.json(
          { error: "Directory does not exist" },
          { status: 400 }
        );
      }
    }

    const existing = getProject(id);
    if (!existing) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const project =
      name !== undefined || directory !== undefined
        ? updateProject(id, {
            ...(name !== undefined ? { name: name.trim() } : {}),
            ...(directory !== undefined ? { directory } : {}),
          })
        : existing;

    return NextResponse.json({ project });
  } catch (error) {
    console.error("Error updating project:", error);
    return NextResponse.json(
      { error: "Failed to update project" },
      { status: 500 }
    );
  }
}

// DELETE /api/projects/[id] - Remove grouping only; sessions become Unfiled
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const deleted = deleteProject(id);

    if (!deleted) {
      return NextResponse.json(
        { error: "Project not found or cannot be deleted" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting project:", error);
    return NextResponse.json(
      { error: "Failed to delete project" },
      { status: 500 }
    );
  }
}
