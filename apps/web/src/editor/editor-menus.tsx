// 斜杠菜单、提到页面的菜单和侧边手柄。
import {
  getDefaultSlashMenuItems,
  insertOrUpdateBlockForSlashMenu,
  filterSuggestionItems,
  type BlockNoteEditor,
} from "@blocknote/core";
import type { FileBlockType, LivePage } from "@workbench/domain";
import { pageLabel } from "../pages/page-tree";
import {
  SideMenu,
  FormattingToolbarController,
  FormattingToolbar,
  BlockTypeSelect,
  BasicTextStyleButton,
  CreateLinkButton,
  SuggestionMenuController,
  SideMenuController,
  type SideMenuProps,
} from "@blocknote/react";
import { BlockDragHandle } from "./block-menu";
import { useContext } from "react";
import { PageListContext } from "./editor-schema";

const SLASH_KEYS = new Set([
  "paragraph",
  "heading",
  "heading_2",
  "heading_3",
  "quote",
  "numbered_list",
  "bullet_list",
  "check_list",
  "toggle_list",
  "code_block",
  "table",
  "divider",
]);

function stripSlashQuery(content: unknown): unknown[] | null {
  if (!Array.isArray(content)) {
    return null;
  }
  const next = content.map((item) => {
    if (typeof item === "object" && item !== null) {
      return { ...(item as Record<string, unknown>) };
    }
    return item;
  });
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const item = next[index] as { type?: string; text?: string };
    if (item?.type === "text" && typeof item.text === "string") {
      const at = item.text.lastIndexOf("/");
      if (at >= 0) {
        item.text = item.text.slice(0, at);
      }
      break;
    }
  }
  return next.filter((item) => {
    const text = item as { type?: string; text?: string };
    return !(text?.type === "text" && text.text === "");
  });
}

function slashItems(
  editor: BlockNoteEditor<any, any, any>,
  query: string,
  onAttach: (blockType: FileBlockType) => void,
  onDatabase: () => void,
  onTemplate?: (blockId: string) => void,
) {
  const defaults = getDefaultSlashMenuItems(editor).filter((item) => SLASH_KEYS.has(String(item.key)));
  const extras = [
    {
      title: "提示",
      aliases: ["callout", "提示"],
      subtext: "浅灰提示",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, { type: "callout" } as never);
      },
    },
    {
      title: "公式",
      aliases: ["math", "公式"],
      subtext: "公式块",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, { type: "mathBlock" } as never);
      },
    },
    {
      title: "行内公式",
      aliases: ["math", "行内"],
      subtext: "插入行内公式",
      onItemClick: () => {
        editor.insertInlineContent([{ type: "mathInline", props: { formula: "" } }] as never);
      },
    },
    {
      title: "图片",
      aliases: ["image", "图片", "png"],
      subtext: "上传图片",
      onItemClick: () => onAttach("imageBlock"),
    },
    {
      title: "文件",
      aliases: ["file", "文件"],
      subtext: "上传文件",
      onItemClick: () => onAttach("fileBlock"),
    },
    {
      title: "PDF",
      aliases: ["pdf", "PDF"],
      subtext: "上传 PDF",
      onItemClick: () => onAttach("pdfBlock"),
    },
    {
      title: "数据库",
      aliases: ["database", "数据库"],
      subtext: "内联数据库",
      onItemClick: () => onDatabase(),
    },
    {
      title: "分栏",
      aliases: ["columns", "分栏", "两栏"],
      subtext: "两栏并排",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, {
          type: "columnList",
          children: [
            { type: "column", children: [{ type: "paragraph" }] },
            { type: "column", children: [{ type: "paragraph" }] },
          ],
        } as never);
      },
    },
  ];
  if (onTemplate) {
    extras.push({
      title: "模板",
      aliases: ["template", "模板"],
      subtext: "插入模板",
      onItemClick: () => {
        const block = editor.getTextCursorPosition().block;
        const content = stripSlashQuery(block.content);
        if (content) {
          editor.updateBlock(block.id, { content } as never);
        }
        onTemplate(block.id);
      },
    });
  }
  return filterSuggestionItems([...defaults, ...extras], query);
}

function mentionItems(editor: BlockNoteEditor<any, any, any>, pages: readonly LivePage[], query: string) {
  const items = pages.map((page) => ({
    title: pageLabel(page.title),
    aliases: [page.title, page.id],
    onItemClick: () => {
      editor.insertInlineContent([{ type: "pageMention", props: { pageId: page.id } }] as never);
    },
  }));
  return filterSuggestionItems(items, query);
}

function EditorSideMenu(props: SideMenuProps) {
  return (
    <SideMenu {...props}>
      <BlockDragHandle />
    </SideMenu>
  );
}

export function EditorMenus({
  editor,
  onAttach,
  onDatabase,
  onTemplate,
}: {
  editor: BlockNoteEditor<any, any, any>;
  onAttach: (blockType: FileBlockType) => void;
  onDatabase: () => void;
  onTemplate?: (blockId: string) => void;
}) {
  const pages = useContext(PageListContext);
  return (
    <>
      <FormattingToolbarController
        formattingToolbar={() => (
          <FormattingToolbar>
            <BlockTypeSelect />
            <BasicTextStyleButton basicTextStyle="bold" />
            <BasicTextStyleButton basicTextStyle="italic" />
            <BasicTextStyleButton basicTextStyle="underline" />
            <BasicTextStyleButton basicTextStyle="strike" />
            <BasicTextStyleButton basicTextStyle="code" />
            <CreateLinkButton />
          </FormattingToolbar>
        )}
      />
      <SuggestionMenuController triggerCharacter="/" getItems={async (query) => slashItems(editor, query, onAttach, onDatabase, onTemplate)} />
      <SuggestionMenuController triggerCharacter="@" getItems={async (query) => mentionItems(editor, pages, query)} />
      <SideMenuController sideMenu={EditorSideMenu} />
    </>
  );
}
