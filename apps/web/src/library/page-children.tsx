import type { LivePage } from "@workbench/domain";
import { useEffect, useState } from "react";
import { PageBlockMenu } from "../editor/block-menu";
import type { PageActions } from "../pages/page-actions";
import { PageIcon } from "../pages/page-icon";
import { usePages } from "../pages/page-store";
import { pageLabel } from "../pages/page-tree";
import { pageHref } from "../platform/nav";

type ChildProps = {
  actions: PageActions;
  onTrash: (page: LivePage) => void;
  onMove: (page: LivePage) => void;
  onPreview: (page: LivePage) => void;
};

function PageChildRow({ child, actions, onTrash, onMove, onPreview }: ChildProps & { child: LivePage }) {
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(child.title);
  const label = pageLabel(child.title);
  useEffect(() => {
    setTitle(child.title);
  }, [child.title]);
  return (
    <li className="page-child">
      <PageIcon name={child.icon} />
      <PageBlockMenu
        label={label}
        page={child}
        favorite={child.isFavorite}
        onRename={() => setRenaming(true)}
        onFavorite={() => void actions.toggleFavorite(child)}
        onIcon={(icon) => void actions.changeIcon(child, icon)}
        onTrash={() => onTrash(child)}
        onDuplicate={() => void actions.duplicate(child)}
        onMove={() => onMove(child)}
        onPreview={() => onPreview(child)}
      />
      {renaming ? (
        <input
          className="tree-rename"
          aria-label="页面标题"
          value={title}
          autoFocus
          onChange={(event) => setTitle(event.currentTarget.value)}
          onBlur={() => {
            setRenaming(false);
            if (title !== child.title) {
              void actions.rename(child, title);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <a href={pageHref(child.id)}>{label}</a>
      )}
    </li>
  );
}

export function PageChildren({ parentId, ...props }: ChildProps & { parentId: string }) {
  const { index } = usePages();
  const children = (index.childrenOf.get(parentId) ?? []).flatMap((id) => index.byId.get(id) ?? []);
  if (children.length === 0) {
    return null;
  }
  return (
    <ul className="page-children">
      {children.map((child) => (
        <PageChildRow key={child.id} child={child} {...props} />
      ))}
    </ul>
  );
}
