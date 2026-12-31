import { useEffect, useRef, useState } from "react";
import { fileContentExists, fileContentPath, fileExists } from "../api/files";
import { PdfView } from "./pdf-view";
import type { FileBlockType } from "@workbench/domain";

type View = "loading" | "missing" | "error" | "ready";

export function StoredFileBlock({ blockType, fileId, name }: { blockType: FileBlockType; fileId: string; name: string }) {
  const [view, setView] = useState<View>("loading");
  const [attempt, setAttempt] = useState(0);
  const fileRef = useRef(fileId);
  fileRef.current = fileId;

  useEffect(() => {
    if (fileId === "") {
      setView("missing");
      return;
    }
    let alive = true;
    setView("loading");
    fileExists(fileId).then(
      (exists) => {
        if (alive) {
          setView(exists ? "ready" : "missing");
        }
      },
      () => {
        if (alive) {
          setView("error");
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [fileId, attempt]);

  return (
    <div className="file-block" contentEditable={false}>
      {view === "loading" ? <p role="status" className="loading">正在读取</p> : null}
      {view === "missing" ? <p role="alert">文件已删除</p> : null}
      {view === "error" ? (
        <p role="alert">
          没能读取这个文件。
          <button type="button" className="ghost hit" onMouseDown={(event) => event.stopPropagation()} onClick={() => setAttempt((current) => current + 1)}>
            重试
          </button>
        </p>
      ) : null}
      {view === "ready" && blockType === "imageBlock" ? (
        <img
          src={fileContentPath(fileId)}
          alt={name || "图片"}
          onError={() => {
            const requested = fileRef.current;
            fileContentExists(requested).then(
              (exists) => {
                if (fileRef.current === requested) {
                  setView(exists ? "error" : "missing");
                }
              },
              () => {
                if (fileRef.current === requested) {
                  setView("error");
                }
              },
            );
          }}
        />
      ) : null}
      {view === "ready" && blockType === "pdfBlock" ? <PdfView fileId={fileId} name={name || "PDF"} /> : null}
      {view === "ready" && blockType === "fileBlock" ? (
        <p>
          <span>{name}</span>
          <a className="hit" href={fileContentPath(fileId)} download={name} onMouseDown={(event) => event.stopPropagation()}>
            下载
          </a>
        </p>
      ) : null}
    </div>
  );
}
