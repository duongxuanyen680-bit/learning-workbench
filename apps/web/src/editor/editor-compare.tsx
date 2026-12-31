import type { PageBlock } from "@workbench/domain";
import { orderServer, draftBlocks, type Snap } from "./editor-content";
import { plainToString } from "./editor-schema";

export function Compare({ saved, local }: { saved: PageBlock[]; local: Snap[] }) {
  const render = (rows: PageBlock[]) => orderServer(rows).map((row) => {
    const text = plainToString(row.content);
    return text || JSON.stringify([row.type, row.props, row.content]);
  }).join("\n");
  return (
    <div className="draft-comparison">
      <div>资料库中的版本<pre>{render(saved)}</pre></div>
      <div>本地草稿<pre>{render(draftBlocks(local))}</pre></div>
    </div>
  );
}
