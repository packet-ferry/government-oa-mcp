#!/usr/bin/env python3
"""
Google NotebookLM (Gemini Notebook) 本地轻量 HTTP 桥接服务（基于 teng-lin/notebooklm-py）。

设计要点：
- 零额外第三方依赖（仅依赖 notebooklm-py 及其自带依赖 + Python 标准库）。
- 单后台 asyncio 事件循环维护一个长连接 NotebookLMClient（开启 keepalive 定期续期 Cookie）。
- 仅监听 127.0.0.1（默认 5056），支持可选 Bearer Token 鉴权（NOTEBOOKLM_BRIDGE_TOKEN）。
- 统一输出符合 government-oa NotebookProvider 契约的 JSON，音频下载带本地缓存与 HTTP Range 断点续传。
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import threading
import time
import traceback
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse
import uuid

from notebooklm import NotebookLMClient

HOST = os.environ.get("NOTEBOOKLM_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("NOTEBOOKLM_BRIDGE_PORT", "5056"))
STORAGE_PATH = os.environ.get(
    "NOTEBOOKLM_STORAGE_PATH",
    os.path.expanduser("~/.notebooklm/storage_state.json"),
)
STATE_DIR = Path(
    os.environ.get(
        "NOTEBOOKLM_BRIDGE_STATE_DIR",
        os.path.join(os.path.dirname(STORAGE_PATH) or "/tmp", "bridge-state"),
    )
)
AUDIO_CACHE_DIR = STATE_DIR / "audio-cache"
SESSIONS_FILE = STATE_DIR / "sessions.json"
BRIDGE_TOKEN = os.environ.get("NOTEBOOKLM_BRIDGE_TOKEN", "").strip()
KEEPALIVE_SECONDS = float(os.environ.get("NOTEBOOKLM_KEEPALIVE_SECONDS", "1800"))
DEFAULT_AUDIO_LANG = os.environ.get("NOTEBOOKLM_AUDIO_LANG", "zh")
INCLUDE_SHARED = os.environ.get("NOTEBOOKLM_INCLUDE_SHARED", "0").strip() == "1"


def iso_dt(v: Any) -> str | None:
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, str) and v:
        return v
    return None


def map_source_status(src: Any) -> str:
    if getattr(src, "is_ready", False):
        return "ready"
    if getattr(src, "is_error", False):
        return "failed"
    if getattr(src, "is_processing", False):
        return "processing"
    st = getattr(src, "status", None)
    val = getattr(st, "value", st)
    if val == 2:
        return "ready"
    if val == 3:
        return "failed"
    if val in (1, 5):
        return "processing"
    return "ready"


def map_source_type(src: Any) -> str:
    if getattr(src, "drive_document_id", None):
        return "link"
    kind = str(getattr(src, "kind", "") or "").lower()
    if "url" in kind or "web" in kind or "youtube" in kind or "drive" in kind:
        return "link"
    if "text" in kind or "pasted" in kind or "markdown" in kind:
        return "text"
    if "pdf" in kind or "audio" in kind or "file" in kind or "image" in kind or "docx" in kind:
        return "upload"
    if getattr(src, "url", None):
        return "link"
    return "text"


def serialize_notebook(nb: Any) -> dict[str, Any]:
    return {
        "id": str(nb.id),
        "name": str(getattr(nb, "title", "") or "未命名笔记本"),
        "description": "",
        "archived": False,
        "source_count": int(getattr(nb, "sources_count", 0) or 0),
        "note_count": 0,
        "created_at": iso_dt(getattr(nb, "created_at", None)),
        "updated_at": iso_dt(getattr(nb, "modified_at", None)),
    }


def serialize_source(src: Any, notebook_id: str) -> dict[str, Any]:
    return {
        "id": str(src.id),
        "notebook_ids": [notebook_id],
        "title": str(getattr(src, "title", None) or getattr(src, "url", None) or "未命名来源"),
        "source_type": map_source_type(src),
        "status": map_source_status(src),
        "url": getattr(src, "url", None),
        "drive_document_id": getattr(src, "drive_document_id", None),
        "created_at": iso_dt(getattr(src, "created_at", None)),
        "updated_at": iso_dt(getattr(src, "last_modified_at", None)),
    }


def serialize_note(note: Any, notebook_id: str) -> dict[str, Any]:
    return {
        "id": str(note.id),
        "notebook_id": str(getattr(note, "notebook_id", None) or notebook_id),
        "title": str(getattr(note, "title", None) or "未命名笔记"),
        "content": str(getattr(note, "content", None) or ""),
        "note_type": "human",
        "created_at": iso_dt(getattr(note, "created_at", None)),
        "updated_at": iso_dt(getattr(note, "created_at", None)),
    }


def encode_podcast_id(notebook_id: str, artifact_id: str) -> str:
    return f"{notebook_id}__{artifact_id}"


def decode_podcast_id(episode_id: str) -> tuple[str | None, str]:
    if "__" in episode_id:
        nb_id, art_id = episode_id.split("__", 1)
        if nb_id and art_id:
            return nb_id, art_id
    return None, episode_id


def serialize_audio_artifact(art: Any, notebook_id: str) -> dict[str, Any]:
    if getattr(art, "is_completed", False):
        status = "completed"
    elif getattr(art, "is_failed", False):
        status = "failed"
    elif getattr(art, "is_processing", False):
        status = "running"
    else:
        status = "queued"
    ep_id = encode_podcast_id(notebook_id, str(art.id))
    return {
        "id": ep_id,
        "artifact_id": str(art.id),
        "name": str(getattr(art, "title", None) or "音频概览"),
        "notebook_id": notebook_id,
        "status": status,
        "audio_available": status == "completed",
        "audio_url": f"/api/kb/podcasts/{ep_id}/audio" if status == "completed" else None,
        "error": None,
        "created_at": iso_dt(getattr(art, "created_at", None)),
    }


class SessionStore:
    """持久化本地多轮会话索引（关联 NotebookLM 的 conversation_id 与消息记录）。"""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._sessions: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        try:
            if self.path.exists():
                data = json.loads(self.path.read_text("utf-8"))
                if isinstance(data, dict):
                    self._sessions = data
        except Exception:
            self._sessions = {}

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._sessions, ensure_ascii=False, indent=2), "utf-8")
        os.replace(tmp, self.path)

    def list_by_notebook(self, notebook_id: str) -> list[dict[str, Any]]:
        with self._lock:
            items = [
                {
                    "id": s["id"],
                    "notebook_id": s["notebook_id"],
                    "title": s["title"],
                    "created_at": s.get("created_at"),
                    "updated_at": s.get("updated_at"),
                }
                for s in self._sessions.values()
                if s.get("notebook_id") == notebook_id
            ]
        items.sort(key=lambda x: str(x.get("updated_at") or ""), reverse=True)
        return items

    def create(self, notebook_id: str, title: str | None = None) -> dict[str, Any]:
        now = datetime.now().isoformat()
        sid = f"nlm_sess_{uuid.uuid4().hex[:12]}"
        rec = {
            "id": sid,
            "notebook_id": notebook_id,
            "title": (title or "新对话").strip()[:80] or "新对话",
            "conversation_id": None,
            "messages": [],
            "created_at": now,
            "updated_at": now,
        }
        with self._lock:
            self._sessions[sid] = rec
            self._save()
        return dict(rec)

    def get(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            s = self._sessions.get(session_id)
            return json.loads(json.dumps(s)) if s else None

    def append_turn(
        self,
        session_id: str,
        notebook_id: str,
        conversation_id: str | None,
        user_text: str,
        assistant_text: str,
        citations: list[dict[str, Any]],
    ) -> dict[str, Any]:
        now = datetime.now().isoformat()
        with self._lock:
            rec = self._sessions.get(session_id)
            if not rec:
                rec = {
                    "id": session_id,
                    "notebook_id": notebook_id,
                    "title": user_text.strip()[:40] or "对话",
                    "conversation_id": conversation_id,
                    "messages": [],
                    "created_at": now,
                    "updated_at": now,
                }
                self._sessions[session_id] = rec
            if conversation_id:
                rec["conversation_id"] = conversation_id
            if rec.get("title") in ("新对话", "对话") and user_text.strip():
                rec["title"] = user_text.strip()[:40]
            rec.setdefault("messages", []).append(
                {
                    "id": f"m_{uuid.uuid4().hex[:10]}",
                    "role": "user",
                    "content": user_text,
                    "created_at": now,
                }
            )
            rec["messages"].append(
                {
                    "id": f"m_{uuid.uuid4().hex[:10]}",
                    "role": "assistant",
                    "content": assistant_text,
                    "citations": citations,
                    "created_at": now,
                }
            )
            # 限制单会话保留最近 100 条消息
            if len(rec["messages"]) > 100:
                rec["messages"] = rec["messages"][-100:]
            rec["updated_at"] = now
            self._save()
            return json.loads(json.dumps(rec))

    def delete(self, session_id: str) -> dict[str, Any] | None:
        with self._lock:
            removed = self._sessions.pop(session_id, None)
            if removed is not None:
                self._save()
            return removed


class NotebookLMBridge:
    def __init__(self, storage_path: str) -> None:
        self.storage_path = storage_path
        self.sessions = SessionStore(SESSIONS_FILE)
        self._client_ctx: Any = None
        self._client: NotebookLMClient | None = None
        self._client_lock = asyncio.Lock()
        self._account_email: str | None = None
        self._last_error: str | None = None
        # 轻量映射缓存，避免每次通过单 ID 操作都全量扫描笔记本
        self._source_to_nb: dict[str, str] = {}
        self._source_titles: dict[str, str] = {}
        self._note_to_nb: dict[str, str] = {}
        self._nb_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._sources_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}

    def _invalidate_caches(self, notebook_id: str | None = None) -> None:
        self._nb_cache = None
        if notebook_id:
            self._sources_cache.pop(notebook_id, None)
        else:
            self._sources_cache.clear()

    async def close_client(self) -> None:
        async with self._client_lock:
            if self._client_ctx is not None:
                try:
                    await self._client_ctx.__aexit__(None, None, None)
                except Exception:
                    pass
            self._client_ctx = None
            self._client = None
            self._account_email = None

    def _master_token_path(self) -> Path:
        return Path(self.storage_path).parent / "master_token.json"

    async def get_client(self, force_reload: bool = False) -> NotebookLMClient:
        if force_reload:
            await self.close_client()
        async with self._client_lock:
            if self._client is not None:
                return self._client
            has_storage = os.path.exists(self.storage_path)
            has_master = self._master_token_path().exists()
            if not has_storage and not has_master:
                msg = f"未找到 Google NotebookLM 登录态文件：{self.storage_path}，请先在 Mac 运行登录脚本并同步凭证。"
                self._last_error = msg
                raise RuntimeError(msg)
            ctx = NotebookLMClient.from_storage(
                path=self.storage_path,
                timeout=60.0,
                keepalive=KEEPALIVE_SECONDS if KEEPALIVE_SECONDS >= 60 else None,
            )
            client = await ctx.__aenter__()
            self._client_ctx = ctx
            self._client = client
            self._last_error = None
            try:
                self._account_email = await client.get_account_email(live_fallback=False)
            except Exception:
                self._account_email = None
            return client

    async def with_retry(self, fn):
        """遇到登录态过期时尝试自动刷新 Cookie（含 master_token 无头重签）并重试。"""
        client = await self.get_client()
        try:
            return await fn(client)
        except Exception as exc:
            err_name = type(exc).__name__.lower()
            err_msg = str(exc).lower()
            auth_keywords = ("auth", "unauthenticated", "cookie", "sign in", "expired", "401", "snlm0e")
            if any(k in err_name or k in err_msg for k in auth_keywords):
                try:
                    await client.refresh_auth()
                    return await fn(client)
                except Exception:
                    # 重新从磁盘加载（若有 master_token.json 会自动无头重签新 Cookie；或载入刚同步的凭证）
                    client = await self.get_client(force_reload=True)
                    return await fn(client)
            raise

    async def health(self) -> dict[str, Any]:
        has_master = self._master_token_path().exists()
        transport = os.environ.get("NOTEBOOKLM_TRANSPORT", "httpx")
        try:
            client = await self.get_client()
            if not self._account_email:
                try:
                    self._account_email = await client.get_account_email(live_fallback=False)
                except Exception:
                    pass
            # 用一次轻量 list 验证会话确实有效
            nbs = await self.list_notebooks()
            return {
                "ok": True,
                "authenticated": True,
                "account_email": self._account_email,
                "notebook_count": len(nbs),
                "has_master_token": has_master,
                "transport": transport,
                "storage_path": self.storage_path,
            }
        except Exception as exc:
            self._last_error = str(exc)
            return {
                "ok": False,
                "authenticated": False,
                "account_email": self._account_email,
                "has_master_token": has_master,
                "transport": transport,
                "storage_path": self.storage_path,
                "error": str(exc),
            }

    async def list_notebooks(self, bypass_cache: bool = False) -> list[dict[str, Any]]:
        now = time.monotonic()
        if not bypass_cache and self._nb_cache and (now - self._nb_cache[0]) < 15.0:
            return self._nb_cache[1]
        raw = await self.with_retry(lambda c: c.notebooks.list())
        if not INCLUDE_SHARED:
            raw = [n for n in raw if getattr(n, "is_owner", True)]
        out = [serialize_notebook(n) for n in raw]
        self._nb_cache = (now, out)
        return out

    async def create_notebook(self, name: str) -> dict[str, Any]:
        nb = await self.with_retry(lambda c: c.notebooks.create(name))
        self._invalidate_caches()
        return serialize_notebook(nb)

    async def update_notebook(self, notebook_id: str, name: str | None) -> dict[str, Any]:
        if name:
            nb = await self.with_retry(lambda c: c.notebooks.rename(notebook_id, name))
        else:
            nb = await self.with_retry(lambda c: c.notebooks.get(notebook_id))
        self._invalidate_caches()
        return serialize_notebook(nb)

    async def delete_notebook(self, notebook_id: str) -> None:
        await self.with_retry(lambda c: c.notebooks.delete(notebook_id))
        self._invalidate_caches()

    async def list_sources(self, notebook_id: str | None = None, bypass_cache: bool = False) -> list[dict[str, Any]]:
        now = time.monotonic()
        if notebook_id:
            cached = self._sources_cache.get(notebook_id)
            if not bypass_cache and cached and (now - cached[0]) < 15.0:
                return cached[1]
            raw = await self.with_retry(lambda c: c.sources.list(notebook_id))
            out = []
            for s in raw:
                item = serialize_source(s, notebook_id)
                self._source_to_nb[item["id"]] = notebook_id
                self._source_titles[item["id"]] = item["title"]
                out.append(item)
            self._sources_cache[notebook_id] = (now, out)
            return out

        # 全局列出所有笔记本的来源（并发限流，避免触发风控）
        nbs = await self.list_notebooks(bypass_cache=bypass_cache)
        sem = asyncio.Semaphore(4)

        async def fetch_one(nb_id: str) -> list[dict[str, Any]]:
            async with sem:
                try:
                    return await self.list_sources(nb_id, bypass_cache=bypass_cache)
                except Exception:
                    return []

        results = await asyncio.gather(*(fetch_one(n["id"]) for n in nbs[:20]))
        merged: list[dict[str, Any]] = []
        for chunk in results:
            merged.extend(chunk)
        return merged

    async def _resolve_source_notebook(self, source_id: str, hint_nb: str | None = None) -> str:
        if hint_nb:
            self._source_to_nb[source_id] = hint_nb
            return hint_nb
        if source_id in self._source_to_nb:
            return self._source_to_nb[source_id]
        # 冷启动后扫描笔记本定位该来源
        await self.list_sources(None, bypass_cache=True)
        nb_id = self._source_to_nb.get(source_id)
        if not nb_id:
            raise KeyError(f"未在 Google NotebookLM 中找到来源 {source_id}")
        return nb_id

    async def get_source_detail(self, source_id: str, notebook_id: str | None = None) -> dict[str, Any]:
        nb_id = await self._resolve_source_notebook(source_id, notebook_id)
        sources = await self.list_sources(nb_id)
        base = next((s for s in sources if s["id"] == source_id), None)
        if not base:
            base = {
                "id": source_id,
                "notebook_ids": [nb_id],
                "title": self._source_titles.get(source_id, source_id),
                "source_type": "unknown",
                "status": "ready",
            }
        full_text = ""
        topics: list[str] = []
        insights: list[dict[str, Any]] = []
        try:
            ft = await self.with_retry(lambda c: c.sources.get_fulltext(nb_id, source_id))
            full_text = str(getattr(ft, "content", "") or "")
            if getattr(ft, "title", None):
                base["title"] = str(ft.title)
        except Exception:
            pass
        try:
            guide = await self.with_retry(lambda c: c.sources.get_guide(nb_id, source_id))
            summary = str(getattr(guide, "summary", "") or "").strip()
            kws = list(getattr(guide, "keywords", ()) or ())
            topics = [str(k) for k in kws if k]
            if summary:
                insights.append({"id": f"guide_{source_id}", "insight_type": "摘要指南", "content": summary})
        except Exception:
            pass
        return {**base, "full_text": full_text, "topics": topics, "insights": insights}

    async def add_text_source(self, notebook_id: str, title: str, content: str) -> dict[str, Any]:
        src = await self.with_retry(lambda c: c.sources.add_text(notebook_id, title, content, wait=False))
        self._invalidate_caches(notebook_id)
        item = serialize_source(src, notebook_id)
        self._source_to_nb[item["id"]] = notebook_id
        self._source_titles[item["id"]] = item["title"]
        return item

    async def add_url_source(self, notebook_id: str, url: str, title: str | None = None) -> dict[str, Any]:
        src = await self.with_retry(lambda c: c.sources.add_url(notebook_id, url, title=title, wait=False))
        self._invalidate_caches(notebook_id)
        item = serialize_source(src, notebook_id)
        self._source_to_nb[item["id"]] = notebook_id
        self._source_titles[item["id"]] = item["title"]
        return item

    async def add_file_source(
        self,
        notebook_id: str,
        filename: str,
        data: bytes,
        mime_type: str | None = None,
        title: str | None = None,
    ) -> dict[str, Any]:
        safe_name = os.path.basename(filename) or "upload.bin"
        tmp_dir = tempfile.mkdtemp(prefix="nlm-up-")
        tmp_path = os.path.join(tmp_dir, safe_name)
        try:
            with open(tmp_path, "wb") as f:
                f.write(data)
            src = await self.with_retry(
                lambda c: c.sources.add_file(
                    notebook_id,
                    tmp_path,
                    mime_type=mime_type,
                    wait=False,
                    title=title,
                )
            )
            self._invalidate_caches(notebook_id)
            item = serialize_source(src, notebook_id)
            self._source_to_nb[item["id"]] = notebook_id
            self._source_titles[item["id"]] = item["title"]
            return item
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    async def update_source(self, source_id: str, title: str | None = None, notebook_id: str | None = None) -> dict[str, Any]:
        nb_id = await self._resolve_source_notebook(source_id, notebook_id)
        if title:
            src = await self.with_retry(lambda c: c.sources.rename(nb_id, source_id, title))
            self._invalidate_caches(nb_id)
            if src is not None:
                return serialize_source(src, nb_id)
        sources = await self.list_sources(nb_id, bypass_cache=True)
        found = next((s for s in sources if s["id"] == source_id), None)
        return found or {
            "id": source_id,
            "notebook_ids": [nb_id],
            "title": title or self._source_titles.get(source_id, source_id),
            "source_type": "unknown",
            "status": "ready",
        }

    async def refresh_source(self, source_id: str, notebook_id: str | None = None) -> dict[str, Any]:
        nb_id = await self._resolve_source_notebook(source_id, notebook_id)
        await self.with_retry(lambda c: c.sources.refresh(nb_id, source_id))
        self._invalidate_caches(nb_id)
        return {"ok": True, "notebook_id": nb_id, "source_id": source_id}

    async def refresh_by_drive_document_id(self, drive_document_id: str) -> dict[str, Any]:
        doc_id = drive_document_id.strip()
        if not doc_id:
            raise ValueError("缺少 drive_document_id")
        all_sources = await self.list_sources(None, bypass_cache=True)
        matched = [s for s in all_sources if s.get("drive_document_id") == doc_id]
        refreshed: list[dict[str, str]] = []
        errors: list[str] = []
        for s in matched:
            nb_id = (s.get("notebook_ids") or [None])[0]
            if not nb_id:
                continue
            try:
                await self.with_retry(lambda c, nid=nb_id, sid=s["id"]: c.sources.refresh(nid, sid))
                self._invalidate_caches(nb_id)
                refreshed.append({"notebook_id": nb_id, "source_id": s["id"], "title": s.get("title") or s["id"]})
            except Exception as exc:
                errors.append(f"{s['id']}: {exc}")
        return {"ok": len(errors) == 0, "matched": len(matched), "refreshed": refreshed, "errors": errors}

    async def attach_drive_document(
        self,
        drive_document_id: str,
        title: str,
        collection: str | None = None,
        notebook_id: str | None = None,
    ) -> dict[str, Any]:
        doc_id = drive_document_id.strip()
        if not doc_id:
            raise ValueError("缺少 drive_document_id")
        all_sources = await self.list_sources(None, bypass_cache=True)
        existing = next((s for s in all_sources if s.get("drive_document_id") == doc_id), None)
        if existing:
            nb_id = (existing.get("notebook_ids") or [None])[0]
            return {
                "ok": True,
                "already_attached": True,
                "notebook_id": nb_id,
                "source_id": existing["id"],
                "title": existing.get("title") or title,
            }

        target_nb = (notebook_id or os.environ.get("NOTEBOOKLM_TARGET_NOTEBOOK_ID", "")).strip() or None
        if not target_nb and collection:
            # 优先挂到已包含同系列分卷的笔记本（如「住建局知识库」）
            col_prefix = collection.strip()
            for s in all_sources:
                if s.get("drive_document_id") and str(s.get("title") or "").startswith(col_prefix):
                    cand = (s.get("notebook_ids") or [None])[0]
                    if cand:
                        target_nb = cand
                        break
        if not target_nb:
            # 次选：挂到包含任何 Google Docs 分卷的笔记本，否则回退到首个自有笔记本
            for s in all_sources:
                if s.get("drive_document_id"):
                    cand = (s.get("notebook_ids") or [None])[0]
                    if cand:
                        target_nb = cand
                        break
        if not target_nb:
            nbs = await self.list_notebooks(bypass_cache=True)
            if not nbs:
                raise RuntimeError("未找到可挂载的目标 Google NotebookLM 笔记本")
            target_nb = nbs[0]["id"]

        clean_title = (title or doc_id).strip()[:200]
        src = await self.with_retry(lambda c: c.sources.add_drive(target_nb, doc_id, clean_title, wait=False))
        self._invalidate_caches(target_nb)
        item = serialize_source(src, target_nb)
        self._source_to_nb[item["id"]] = target_nb
        self._source_titles[item["id"]] = item["title"]
        return {
            "ok": True,
            "already_attached": False,
            "notebook_id": target_nb,
            "source_id": item["id"],
            "title": item["title"],
        }

    async def delete_source(self, source_id: str, notebook_id: str | None = None) -> None:
        nb_id = await self._resolve_source_notebook(source_id, notebook_id)
        await self.with_retry(lambda c: c.sources.delete(nb_id, source_id))
        self._source_to_nb.pop(source_id, None)
        self._source_titles.pop(source_id, None)
        self._invalidate_caches(nb_id)

    async def copy_source(self, target_notebook_id: str, source_id: str) -> None:
        src_nb = await self._resolve_source_notebook(source_id)
        if src_nb == target_notebook_id:
            return
        await self.with_retry(lambda c: c.sources.copy(src_nb, [source_id], target_notebook_id))
        self._invalidate_caches(target_notebook_id)

    async def _build_citations(self, notebook_id: str, refs: list[Any]) -> list[dict[str, Any]]:
        if not refs:
            return []
        # 确保该笔记本的来源标题已加载
        if any(str(getattr(r, "source_id", "")) not in self._source_titles for r in refs):
            try:
                await self.list_sources(notebook_id)
            except Exception:
                pass
        citations: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for idx, ref in enumerate(refs):
            sid = str(getattr(ref, "source_id", "") or "")
            if not sid:
                continue
            excerpt = str(getattr(ref, "cited_text", "") or "").strip()[:600]
            dedup_key = (sid, excerpt[:80])
            if dedup_key in seen:
                continue
            seen.add(dedup_key)
            self._source_to_nb[sid] = notebook_id
            citations.append(
                {
                    "index": int(getattr(ref, "citation_number", None) or (len(citations) + 1)),
                    "source_id": sid,
                    "title": self._source_titles.get(sid, sid),
                    "excerpt": excerpt,
                    "location": None,
                }
            )
        return citations

    async def execute_chat(
        self,
        notebook_id: str,
        session_id: str,
        message: str,
        source_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        sess = self.sessions.get(session_id)
        conv_id = sess.get("conversation_id") if sess else None
        # NotebookLM 的 source_ids 传 None 代表该笔记本全部来源；空列表则也按 None 处理
        effective_sources = source_ids if source_ids else None
        res = await self.with_retry(
            lambda c: c.chat.ask(
                notebook_id,
                message,
                source_ids=effective_sources,
                conversation_id=conv_id,
            )
        )
        answer = str(getattr(res, "answer", "") or "").strip()
        next_conv_id = str(getattr(res, "conversation_id", "") or conv_id or "") or None
        citations = await self._build_citations(notebook_id, list(getattr(res, "references", []) or []))
        self.sessions.append_turn(session_id, notebook_id, next_conv_id, message, answer, citations)
        return {
            "session_id": session_id,
            "conversation_id": next_conv_id,
            "answer": answer,
            "citations": citations,
        }

    async def delete_session(self, session_id: str) -> None:
        removed = self.sessions.delete(session_id)
        if removed and removed.get("conversation_id") and removed.get("notebook_id"):
            nb_id = removed["notebook_id"]
            conv_id = removed["conversation_id"]
            try:
                await self.with_retry(lambda c: c.chat.delete_conversation(nb_id, conv_id))
            except Exception:
                pass

    async def search(self, query: str, limit: int = 8, notebook_id: str | None = None) -> list[dict[str, Any]]:
        target_nbs: list[dict[str, Any]]
        if notebook_id:
            target_nbs = [{"id": notebook_id, "name": ""}]
        else:
            all_nbs = await self.list_notebooks()
            target_nbs = [n for n in all_nbs if int(n.get("source_count") or 0) > 0][:6]
            if not target_nbs:
                target_nbs = all_nbs[:4]

        sem = asyncio.Semaphore(3)

        async def search_nb(nb_id: str) -> list[dict[str, Any]]:
            async with sem:
                try:
                    chunks = await self.with_retry(lambda c: c.sources.search(nb_id, query, limit=limit))
                    if chunks and any(str(ch.source_id) not in self._source_titles for ch in chunks):
                        try:
                            await self.list_sources(nb_id)
                        except Exception:
                            pass
                    out = []
                    for ch in chunks:
                        sid = str(ch.source_id)
                        self._source_to_nb[sid] = nb_id
                        rank = int(getattr(ch, "rank", 0) or 0)
                        out.append(
                            {
                                "id": f"{sid}:{rank}",
                                "source_id": sid,
                                "title": self._source_titles.get(sid, sid),
                                "snippet": str(getattr(ch, "text", "") or "").strip()[:500],
                                "score": max(0.1, 1.0 - rank * 0.05),
                                "kind": "source",
                            }
                        )
                    return out
                except Exception:
                    return []

        nested = await asyncio.gather(*(search_nb(n["id"]) for n in target_nbs))
        hits: list[dict[str, Any]] = []
        for part in nested:
            hits.extend(part)
        hits.sort(key=lambda h: float(h.get("score") or 0), reverse=True)
        return hits[:limit]

    async def ask_global(self, question: str) -> dict[str, Any]:
        nbs = await self.list_notebooks()
        active_nbs = [n for n in nbs if int(n.get("source_count") or 0) > 0]
        if not active_nbs:
            active_nbs = nbs
        if not active_nbs:
            return {"answer": "当前 Google NotebookLM 中尚未找到包含来源的笔记本。", "citations": []}
        if len(active_nbs) == 1:
            nb = active_nbs[0]
            res = await self.with_retry(lambda c: c.chat.ask(nb["id"], question))
            cits = await self._build_citations(nb["id"], list(getattr(res, "references", []) or []))
            return {"answer": str(getattr(res, "answer", "") or "").strip(), "citations": cits}

        # 先尝试跨本检索挑出最相关的前 3 个笔记本，若不支持/无命中则取前 3 个非空笔记本并行问答
        selected_ids: list[str] = []
        try:
            hits = await self.search(question, limit=6)
            for h in hits:
                nb_id = self._source_to_nb.get(h["source_id"])
                if nb_id and nb_id not in selected_ids:
                    selected_ids.append(nb_id)
                if len(selected_ids) >= 3:
                    break
        except Exception:
            pass

        if not selected_ids:
            selected_ids = [n["id"] for n in active_nbs[:3]]

        nb_name_by_id = {n["id"]: n["name"] for n in active_nbs}
        sem = asyncio.Semaphore(3)

        async def ask_one(nb_id: str) -> tuple[str, str, list[dict[str, Any]]]:
            async with sem:
                try:
                    res = await self.with_retry(lambda c: c.chat.ask(nb_id, question))
                    ans = str(getattr(res, "answer", "") or "").strip()
                    cits = await self._build_citations(nb_id, list(getattr(res, "references", []) or []))
                    return nb_id, ans, cits
                except Exception:
                    return nb_id, "", []

        parts = await asyncio.gather(*(ask_one(nb_id) for nb_id in selected_ids))
        valid = [(nb_id, ans, cits) for nb_id, ans, cits in parts if ans]
        if not valid:
            return {"answer": "未在现有笔记本中检索到直接相关的答案，请切换到指定笔记本后重试。", "citations": []}
        if len(valid) == 1:
            return {"answer": valid[0][1], "citations": valid[0][2]}

        merged_sections: list[str] = []
        merged_citations: list[dict[str, Any]] = []
        for nb_id, ans, cits in valid:
            merged_sections.append(f"### 来自笔记本《{nb_name_by_id.get(nb_id, nb_id)}》\n{ans}")
            for c in cits:
                merged_citations.append({**c, "index": len(merged_citations) + 1})
        return {"answer": "\n\n".join(merged_sections), "citations": merged_citations}

    async def list_notes(self, notebook_id: str | None = None) -> list[dict[str, Any]]:
        if notebook_id:
            raw = await self.with_retry(lambda c: c.notes.list(notebook_id))
            out = []
            for n in raw:
                item = serialize_note(n, notebook_id)
                self._note_to_nb[item["id"]] = notebook_id
                out.append(item)
            return out
        nbs = await self.list_notebooks()
        sem = asyncio.Semaphore(4)

        async def fetch_one(nb_id: str) -> list[dict[str, Any]]:
            async with sem:
                try:
                    return await self.list_notes(nb_id)
                except Exception:
                    return []

        nested = await asyncio.gather(*(fetch_one(n["id"]) for n in nbs[:12]))
        merged: list[dict[str, Any]] = []
        for part in nested:
            merged.extend(part)
        return merged

    async def create_note(self, notebook_id: str, title: str, content: str) -> dict[str, Any]:
        note = await self.with_retry(lambda c: c.notes.create(notebook_id, title=title, content=content))
        item = serialize_note(note, notebook_id)
        self._note_to_nb[item["id"]] = notebook_id
        return item

    async def _resolve_note_notebook(self, note_id: str, hint_nb: str | None = None) -> str:
        if hint_nb:
            self._note_to_nb[note_id] = hint_nb
            return hint_nb
        if note_id in self._note_to_nb:
            return self._note_to_nb[note_id]
        await self.list_notes(None)
        nb_id = self._note_to_nb.get(note_id)
        if not nb_id:
            raise KeyError(f"未找到笔记 {note_id}")
        return nb_id

    async def update_note(
        self, note_id: str, title: str | None = None, content: str | None = None, notebook_id: str | None = None
    ) -> dict[str, Any]:
        nb_id = await self._resolve_note_notebook(note_id, notebook_id)
        cur = await self.with_retry(lambda c: c.notes.get(nb_id, note_id))
        next_title = title if title is not None else str(getattr(cur, "title", "") or "未命名笔记")
        next_content = content if content is not None else str(getattr(cur, "content", "") or "")
        await self.with_retry(lambda c: c.notes.update(nb_id, note_id, content=next_content, title=next_title))
        return {
            "id": note_id,
            "notebook_id": nb_id,
            "title": next_title,
            "content": next_content,
            "note_type": "human",
            "updated_at": datetime.now().isoformat(),
        }

    async def delete_note(self, note_id: str, notebook_id: str | None = None) -> None:
        nb_id = await self._resolve_note_notebook(note_id, notebook_id)
        await self.with_retry(lambda c: c.notes.delete(nb_id, note_id))
        self._note_to_nb.pop(note_id, None)

    async def list_podcasts(self, notebook_id: str | None = None) -> list[dict[str, Any]]:
        if notebook_id:
            raw = await self.with_retry(lambda c: c.artifacts.list_audio(notebook_id))
            return [serialize_audio_artifact(a, notebook_id) for a in raw]
        nbs = await self.list_notebooks()
        sem = asyncio.Semaphore(4)

        async def fetch_one(nb_id: str) -> list[dict[str, Any]]:
            async with sem:
                try:
                    raw = await self.with_retry(lambda c: c.artifacts.list_audio(nb_id))
                    return [serialize_audio_artifact(a, nb_id) for a in raw]
                except Exception:
                    return []

        nested = await asyncio.gather(*(fetch_one(n["id"]) for n in nbs[:12]))
        merged: list[dict[str, Any]] = []
        for part in nested:
            merged.extend(part)
        merged.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
        return merged

    async def generate_podcast(
        self,
        notebook_id: str | None,
        episode_name: str,
        source_ids: list[str] | None = None,
        instructions: str | None = None,
        language: str | None = None,
    ) -> dict[str, Any]:
        nb_id = notebook_id
        if not nb_id:
            nbs = await self.list_notebooks()
            if not nbs:
                raise ValueError("请先选择要生成音频概览的笔记本")
            nb_id = nbs[0]["id"]
        prompt_parts = []
        if episode_name.strip():
            prompt_parts.append(f"主题：{episode_name.strip()}")
        if instructions and instructions.strip():
            prompt_parts.append(instructions.strip())
        final_inst = "\n".join(prompt_parts) or None
        status = await self.with_retry(
            lambda c: c.artifacts.generate_audio(
                nb_id,
                source_ids=source_ids if source_ids else None,
                language=language or DEFAULT_AUDIO_LANG,
                instructions=final_inst,
            )
        )
        task_id = str(getattr(status, "task_id", "") or uuid.uuid4().hex[:12])
        ep_id = encode_podcast_id(nb_id, task_id)
        return {
            "id": ep_id,
            "artifact_id": task_id,
            "name": episode_name.strip() or "音频概览",
            "notebook_id": nb_id,
            "status": "queued",
            "audio_available": False,
            "audio_url": None,
            "error": getattr(status, "error", None),
            "created_at": datetime.now().isoformat(),
        }

    async def ensure_audio_file(self, episode_id: str) -> Path:
        nb_id, art_id = decode_podcast_id(episode_id)
        if not nb_id:
            # 兜底遍历查找所属笔记本
            all_eps = await self.list_podcasts()
            matched = next((e for e in all_eps if e.get("artifact_id") == art_id or e.get("id") == episode_id), None)
            if not matched:
                raise KeyError(f"未找到音频概览 {episode_id}")
            nb_id = matched["notebook_id"]
            art_id = matched["artifact_id"]
        AUDIO_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        safe_key = f"{nb_id}__{art_id}".replace("/", "_")
        out_path = AUDIO_CACHE_DIR / f"{safe_key}.m4a"
        if out_path.exists() and out_path.stat().st_size > 0:
            return out_path
        tmp_path = AUDIO_CACHE_DIR / f"{safe_key}.{uuid.uuid4().hex[:6]}.part"
        try:
            await self.with_retry(lambda c: c.artifacts.download_audio(nb_id, str(tmp_path), artifact_id=art_id))
            os.replace(tmp_path, out_path)
            return out_path
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass


class AsyncRunner:
    """单后台 asyncio 事件循环线程，供 ThreadingHTTPServer 安全提交协程。"""

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self._run, name="nlm-loop", daemon=True)
        self.thread.start()

    def _run(self) -> None:
        asyncio.set_event_loop(self.loop)
        self.loop.run_forever()

    def run(self, coro, timeout: float = 300.0):
        fut = asyncio.run_coroutine_threadsafe(coro, self.loop)
        return fut.result(timeout=timeout)

    def stop(self) -> None:
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(timeout=3.0)


BRIDGE = NotebookLMBridge(STORAGE_PATH)
RUNNER = AsyncRunner()


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write(f"[notebooklm-bridge] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()

    def _check_auth(self) -> bool:
        if not BRIDGE_TOKEN:
            return True
        auth = self.headers.get("Authorization", "")
        if auth == f"Bearer {BRIDGE_TOKEN}":
            return True
        self._send_json(401, {"error": "Unauthorized"})
        return False

    def _send_json(self, status: int, obj: Any) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return b""
        if length > 25 * 1024 * 1024:
            raise ValueError("请求体超过 25 MB 限制")
        return self.rfile.read(length)

    def _read_json(self) -> dict[str, Any]:
        raw = self._read_body()
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}

    def _send_audio(self, file_path: Path) -> None:
        size = file_path.stat().st_size
        ctype = mimetypes.guess_type(str(file_path))[0] or "audio/mp4"
        range_hdr = self.headers.get("Range")
        start = 0
        end = size - 1
        status = 200
        if range_hdr and range_hdr.startswith("bytes="):
            spec = range_hdr[6:].split(",")[0].strip()
            s_part, _, e_part = spec.partition("-")
            try:
                if s_part:
                    start = int(s_part)
                    end = int(e_part) if e_part else size - 1
                elif e_part:
                    suffix = int(e_part)
                    start = max(0, size - suffix)
                    end = size - 1
                if start < 0 or end >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206
            except ValueError:
                start, end, status = 0, size - 1, 200
        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(file_path, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _dispatch(self, method: str) -> None:
        if not self._check_auth():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        qs = parse_qs(parsed.query)
        q1 = lambda k: (qs.get(k) or [None])[0]

        try:
            # ---------- Health & Reload ----------
            if method == "GET" and path == "/health":
                res = RUNNER.run(BRIDGE.health(), timeout=30.0)
                self._send_json(200 if res.get("ok") else 503, res)
                return
            if method == "POST" and path == "/reload":
                RUNNER.run(BRIDGE.get_client(force_reload=True), timeout=30.0)
                res = RUNNER.run(BRIDGE.health(), timeout=30.0)
                self._send_json(200, res)
                return

            # ---------- Notebooks ----------
            if method == "GET" and path == "/notebooks":
                nbs = RUNNER.run(BRIDGE.list_notebooks(bypass_cache=q1("fresh") == "1"), timeout=45.0)
                self._send_json(200, {"notebooks": nbs})
                return
            if method == "POST" and path == "/notebooks":
                b = self._read_json()
                nb = RUNNER.run(BRIDGE.create_notebook(str(b.get("name") or "")), timeout=45.0)
                self._send_json(200, {"notebook": nb})
                return

            parts = [unquote(seg) for seg in path.strip("/").split("/") if seg]

            if len(parts) == 2 and parts[0] == "notebooks":
                nb_id = parts[1]
                if method == "PATCH":
                    b = self._read_json()
                    nb = RUNNER.run(BRIDGE.update_notebook(nb_id, b.get("name")), timeout=45.0)
                    self._send_json(200, {"notebook": nb})
                    return
                if method == "DELETE":
                    RUNNER.run(BRIDGE.delete_notebook(nb_id), timeout=45.0)
                    self._send_json(200, {"ok": True})
                    return

            # ---------- Sources ----------
            if method == "GET" and path == "/sources":
                sources = RUNNER.run(BRIDGE.list_sources(q1("notebook_id")), timeout=90.0)
                self._send_json(200, {"sources": sources})
                return

            if len(parts) == 3 and parts[0] == "notebooks" and parts[2] == "sources" and method == "GET":
                sources = RUNNER.run(BRIDGE.list_sources(parts[1]), timeout=60.0)
                self._send_json(200, {"sources": sources})
                return

            if len(parts) == 4 and parts[0] == "notebooks" and parts[2] == "sources" and method == "POST":
                nb_id, kind = parts[1], parts[3]
                if kind == "text":
                    b = self._read_json()
                    src = RUNNER.run(
                        BRIDGE.add_text_source(nb_id, str(b.get("title") or "未命名"), str(b.get("content") or "")),
                        timeout=90.0,
                    )
                    self._send_json(200, {"source": src})
                    return
                if kind == "url":
                    b = self._read_json()
                    src = RUNNER.run(
                        BRIDGE.add_url_source(nb_id, str(b.get("url") or ""), b.get("title")),
                        timeout=90.0,
                    )
                    self._send_json(200, {"source": src})
                    return
                if kind == "file":
                    raw = self._read_body()
                    filename = unquote(self.headers.get("X-Filename", "upload.bin"))
                    title = unquote(self.headers.get("X-Title", "")) or filename
                    mime_type = self.headers.get("Content-Type") or None
                    src = RUNNER.run(
                        BRIDGE.add_file_source(nb_id, filename, raw, mime_type=mime_type, title=title),
                        timeout=180.0,
                    )
                    self._send_json(200, {"source": src})
                    return
                if kind == "link":
                    b = self._read_json()
                    RUNNER.run(BRIDGE.copy_source(nb_id, str(b.get("source_id") or "")), timeout=60.0)
                    self._send_json(200, {"ok": True})
                    return

            if len(parts) == 2 and parts[0] == "sources":
                sid = parts[1]
                if method == "GET":
                    detail = RUNNER.run(BRIDGE.get_source_detail(sid, q1("notebook_id")), timeout=60.0)
                    self._send_json(200, detail)
                    return
                if method == "PATCH":
                    b = self._read_json()
                    src = RUNNER.run(BRIDGE.update_source(sid, b.get("title"), b.get("notebook_id")), timeout=60.0)
                    self._send_json(200, {"source": src})
                    return
                if method == "DELETE":
                    RUNNER.run(BRIDGE.delete_source(sid, q1("notebook_id")), timeout=60.0)
                    self._send_json(200, {"ok": True})
                    return

            if method == "POST" and path == "/sources/refresh-by-drive":
                b = self._read_json()
                res = RUNNER.run(BRIDGE.refresh_by_drive_document_id(str(b.get("drive_document_id") or "")), timeout=90.0)
                self._send_json(200, res)
                return

            if method == "POST" and path == "/sources/attach-drive":
                b = self._read_json()
                res = RUNNER.run(
                    BRIDGE.attach_drive_document(
                        drive_document_id=str(b.get("drive_document_id") or ""),
                        title=str(b.get("title") or ""),
                        collection=b.get("collection"),
                        notebook_id=b.get("notebook_id"),
                    ),
                    timeout=90.0,
                )
                self._send_json(200, res)
                return

            if len(parts) == 3 and parts[0] == "sources" and parts[2] == "refresh" and method == "POST":
                b = self._read_json()
                res = RUNNER.run(BRIDGE.refresh_source(parts[1], b.get("notebook_id")), timeout=90.0)
                self._send_json(200, res)
                return

            # ---------- Sessions & Chat ----------
            if method == "GET" and path == "/sessions":
                nb_id = q1("notebook_id") or ""
                self._send_json(200, {"sessions": BRIDGE.sessions.list_by_notebook(nb_id)})
                return
            if method == "POST" and path == "/sessions":
                b = self._read_json()
                sess = BRIDGE.sessions.create(str(b.get("notebook_id") or ""), b.get("title"))
                self._send_json(200, {"session": sess})
                return
            if len(parts) == 2 and parts[0] == "sessions":
                sid = parts[1]
                if method == "GET":
                    sess = BRIDGE.sessions.get(sid)
                    if not sess:
                        self._send_json(404, {"error": "会话不存在"})
                        return
                    self._send_json(200, sess)
                    return
                if method == "DELETE":
                    RUNNER.run(BRIDGE.delete_session(sid), timeout=30.0)
                    self._send_json(200, {"ok": True})
                    return

            if method == "POST" and path == "/chat/execute":
                b = self._read_json()
                res = RUNNER.run(
                    BRIDGE.execute_chat(
                        notebook_id=str(b.get("notebook_id") or ""),
                        session_id=str(b.get("session_id") or ""),
                        message=str(b.get("message") or ""),
                        source_ids=b.get("source_ids"),
                    ),
                    timeout=240.0,
                )
                self._send_json(200, res)
                return

            # ---------- Search & Global Ask ----------
            if method == "POST" and path == "/search":
                b = self._read_json()
                hits = RUNNER.run(
                    BRIDGE.search(
                        str(b.get("query") or ""),
                        limit=int(b.get("limit") or 8),
                        notebook_id=b.get("notebook_id"),
                    ),
                    timeout=90.0,
                )
                self._send_json(200, {"hits": hits})
                return

            if method == "POST" and path == "/search/ask":
                b = self._read_json()
                res = RUNNER.run(BRIDGE.ask_global(str(b.get("question") or "")), timeout=240.0)
                self._send_json(200, res)
                return

            # ---------- Notes ----------
            if method == "GET" and path == "/notes":
                notes = RUNNER.run(BRIDGE.list_notes(q1("notebook_id")), timeout=60.0)
                self._send_json(200, {"notes": notes})
                return
            if method == "POST" and path == "/notes":
                b = self._read_json()
                note = RUNNER.run(
                    BRIDGE.create_note(
                        str(b.get("notebook_id") or ""),
                        str(b.get("title") or "未命名笔记"),
                        str(b.get("content") or ""),
                    ),
                    timeout=60.0,
                )
                self._send_json(200, {"note": note})
                return
            if len(parts) == 2 and parts[0] == "notes":
                nid = parts[1]
                if method == "PATCH":
                    b = self._read_json()
                    note = RUNNER.run(
                        BRIDGE.update_note(nid, b.get("title"), b.get("content"), b.get("notebook_id")),
                        timeout=60.0,
                    )
                    self._send_json(200, {"note": note})
                    return
                if method == "DELETE":
                    RUNNER.run(BRIDGE.delete_note(nid, q1("notebook_id")), timeout=60.0)
                    self._send_json(200, {"ok": True})
                    return

            # ---------- Podcasts (Audio Overviews) ----------
            if method == "GET" and path == "/podcasts":
                eps = RUNNER.run(BRIDGE.list_podcasts(q1("notebook_id")), timeout=90.0)
                self._send_json(200, {"episodes": eps})
                return
            if method == "POST" and path == "/podcasts/generate":
                b = self._read_json()
                ep = RUNNER.run(
                    BRIDGE.generate_podcast(
                        notebook_id=b.get("notebook_id"),
                        episode_name=str(b.get("episode_name") or "音频概览"),
                        source_ids=b.get("source_ids"),
                        instructions=b.get("instructions"),
                        language=b.get("language"),
                    ),
                    timeout=90.0,
                )
                self._send_json(200, {"episode": ep})
                return
            if len(parts) == 3 and parts[0] == "podcasts" and parts[2] == "audio" and method == "GET":
                audio_path = RUNNER.run(BRIDGE.ensure_audio_file(parts[1]), timeout=180.0)
                self._send_audio(audio_path)
                return

            self._send_json(404, {"error": f"Unknown route: {method} {path}"})
        except KeyError as exc:
            self._send_json(404, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
        except Exception as exc:
            sys.stderr.write(f"[notebooklm-bridge] ERROR {method} {path}: {exc}\n{traceback.format_exc()}\n")
            sys.stderr.flush()
            self._send_json(502, {"error": str(exc)})

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")


def main() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), BridgeHandler)
    sys.stderr.write(
        f"[notebooklm-bridge] listening on http://{HOST}:{PORT} (storage={STORAGE_PATH})\n"
    )
    sys.stderr.flush()

    def _shutdown(*_args: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        try:
            RUNNER.run(BRIDGE.close_client(), timeout=5.0)
        except Exception:
            pass
        RUNNER.stop()


if __name__ == "__main__":
    main()
