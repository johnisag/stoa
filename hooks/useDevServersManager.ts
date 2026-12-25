import { useState, useCallback } from "react";
import { useCreateDevServer } from "@/data/dev-servers";

interface CreateDevServerOptions {
  projectId: string;
  type: "node" | "docker";
  name: string;
  command: string;
  workingDirectory: string;
  ports?: number[];
}

export function useDevServersManager() {
  const [startDevServerProjectId, setStartDevServerProjectId] = useState<
    string | null
  >(null);
  const createMutation = useCreateDevServer();

  const startDevServer = useCallback((projectId: string) => {
    setStartDevServerProjectId(projectId);
  }, []);

  const createDevServer = useCallback(
    async (opts: CreateDevServerOptions) => {
      await createMutation.mutateAsync(opts);
      setStartDevServerProjectId(null);
    },
    [createMutation]
  );

  return {
    startDevServerProjectId,
    setStartDevServerProjectId,
    startDevServer,
    createDevServer,
  };
}
