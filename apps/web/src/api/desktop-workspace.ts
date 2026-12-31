import type { MirrorStatus, WorkspaceStatus } from "@workbench/desktop-contract";
import { load } from "./http";
import { sameBuild } from "./read";

type MirrorResult = { mirror: MirrorStatus | null };

export function loadWorkspaceStatus(): Promise<WorkspaceStatus> {
  return load("/api/desktop/workspace/status", sameBuild<WorkspaceStatus>);
}

export async function rebuildMirror(): Promise<MirrorStatus | null> {
  return (await load("/api/desktop/workspace/mirror/rebuild", sameBuild<MirrorResult>, { method: "POST" })).mirror;
}

/** 换一个目录另建镜像，原目录内容保留。 */
export async function switchMirrorDir(mirrorDirName: string): Promise<MirrorStatus | null> {
  const switched = await load("/api/desktop/workspace/mirror/alternate", sameBuild<MirrorResult>, {
    method: "POST", json: { mirrorDirName },
  });
  return switched.mirror;
}
