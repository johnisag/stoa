import { NextResponse } from "next/server";
import { resolveModelForAgent, isSafeModel } from "@/lib/model-catalog";
import { isValidAgentType, type AgentType } from "@/lib/providers";
import { providerHostError } from "@/lib/providers/host-support";
import { spawnWorker } from "@/lib/orchestration";
import {
  parseJsonBody,
  getAllowedPathRoots,
  resolveRealSandboxedPath,
} from "@/lib/api-security";

export async function POST(request: Request) {
  const parsed = await parseJsonBody<{
    conductorSessionId?: string;
    task?: string;
    workingDirectory?: string;
    branchName?: string;
    useWorktree?: boolean;
    model?: string;
    agentType?: string;
  }>(request);
  if (!parsed.ok) return parsed.response;

  const body = parsed.data;
  const {
    conductorSessionId,
    task,
    workingDirectory,
    branchName,
    useWorktree = true,
    model,
    agentType: rawAgentType = "claude",
  } = body;
  const agentType: AgentType = isValidAgentType(rawAgentType)
    ? rawAgentType
    : "claude";
  const hostError = providerHostError(agentType);
  if (hostError) {
    return NextResponse.json({ error: hostError }, { status: 400 });
  }
  const resolvedModel = resolveModelForAgent(
    agentType,
    typeof model === "string" ? model.trim() : model
  );

  // Clamp at the write boundary: a free-text-agent model rides into the spawn.
  // Reject a non-empty, shell-unsafe model (empty/default is fine).
  if (resolvedModel && !isSafeModel(resolvedModel)) {
    return NextResponse.json(
      { error: `Invalid model: ${resolvedModel}` },
      { status: 400 }
    );
  }

  if (!conductorSessionId || !task || !workingDirectory) {
    return NextResponse.json(
      {
        error:
          "Missing required fields: conductorSessionId, task, workingDirectory",
      },
      { status: 400 }
    );
  }

  // workingDirectory must resolve inside a registered project/repo root.
  const roots = getAllowedPathRoots();
  const { allowed, resolved } = await resolveRealSandboxedPath(
    workingDirectory,
    roots
  );
  if (!allowed) {
    return NextResponse.json(
      { error: "workingDirectory is outside the allowed workspace" },
      { status: 403 }
    );
  }

  try {
    const session = await spawnWorker({
      conductorSessionId,
      task,
      workingDirectory: resolved,
      branchName,
      useWorktree,
      model: resolvedModel,
      agentType,
    });

    return NextResponse.json({ session });
  } catch (error) {
    console.error("Failed to spawn worker:", error);
    return NextResponse.json(
      { error: "Failed to spawn worker" },
      { status: 500 }
    );
  }
}
