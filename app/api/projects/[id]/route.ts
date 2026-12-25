import { NextRequest, NextResponse } from "next/server";
import {
  getProjectWithDevServers,
  updateProject,
  deleteProject,
  toggleProjectExpanded,
  InvalidModelError,
} from "@/lib/projects";
import { parseJsonBody } from "@/lib/api-security";
import { parseVerifySteps } from "@/lib/dispatch/verify";
import { isValidAgentType, type AgentType } from "@/lib/providers";
import { db, queries, type DevServer } from "@/lib/db";
import { removeServer } from "@/lib/dev-servers";

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/projects/[id] - Get a single project with dev servers
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const project = getProjectWithDevServers(id);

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

// PATCH /api/projects/[id] - Update a project
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const parsed = await parseJsonBody<{
    name?: string;
    workingDirectory?: string;
    agentType?: string;
    defaultModel?: string;
    initialPrompt?: string;
    verifyCommand?: string | null;
    expanded?: boolean;
  }>(request);
  if (!parsed.ok) return parsed.response;

  try {
    const { id } = await params;
    const {
      name,
      workingDirectory,
      agentType,
      defaultModel,
      initialPrompt,
      verifyCommand,
      expanded,
    } = parsed.data;

    // #19: a non-empty verify command must pass Stoa's no-shell grammar BEFORE
    // it can be stored (blank/null clears it — badge disabled).
    if (typeof verifyCommand === "string" && verifyCommand.trim()) {
      const check = parseVerifySteps(verifyCommand.trim());
      if (!("steps" in check)) {
        return NextResponse.json({ error: check.error }, { status: 400 });
      }
    }

    // Validate the agent against the provider registry (same guard as POST).
    if (agentType !== undefined && !isValidAgentType(agentType)) {
      return NextResponse.json(
        { error: `Invalid agent type: ${agentType}` },
        { status: 400 }
      );
    }

    // Handle expanded toggle separately
    if (typeof expanded === "boolean") {
      toggleProjectExpanded(id, expanded);
    }

    // Update other fields if provided
    if (
      name ||
      workingDirectory ||
      agentType ||
      defaultModel ||
      initialPrompt !== undefined ||
      verifyCommand !== undefined
    ) {
      const project = updateProject(id, {
        name,
        working_directory: workingDirectory,
        agent_type: agentType as AgentType | undefined,
        default_model: defaultModel,
        initial_prompt: initialPrompt,
        verify_command:
          verifyCommand === undefined
            ? undefined
            : verifyCommand && verifyCommand.trim()
              ? verifyCommand.trim()
              : null,
      });

      if (!project) {
        return NextResponse.json(
          { error: "Project not found or cannot be modified" },
          { status: 404 }
        );
      }
    }

    const updated = getProjectWithDevServers(id);
    return NextResponse.json({ project: updated });
  } catch (error) {
    if (error instanceof InvalidModelError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error updating project:", error);
    return NextResponse.json(
      { error: "Failed to update project" },
      { status: 500 }
    );
  }
}

// DELETE /api/projects/[id] - Delete a project
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    // deleteProject only deletes the dev-server rows. Stop the processes first,
    // or they keep running with nothing left in Stoa to stop them.
    const servers = queries.getDevServersByProject(db).all(id) as DevServer[];
    await Promise.allSettled(servers.map((s) => removeServer(s.id)));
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
