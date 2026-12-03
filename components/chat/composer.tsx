"use client";

import { useFreshDocTitles } from "@/components/chat/doc-titles";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type MutableRefObject, type ReactNode, type RefObject } from "react";
import Button from "@/components/_ui/button";
import { Input } from "@/components/_ui/input";
import { UploadQueue } from "@/components/chat/attachments";
import { useChat } from "@/components/chat/chat-context";
import ChatInput, { CHAT_INPUT, type ChatCaret, type ChatInputHandle, type LinkTarget } from "@/components/chat/chat-input";
import EmojiPopover from "@/components/chat/emoji-popover";
import SendLaterMenu from "@/components/chat/send-later";
import { attachmentQueued, queuedAttachment, useUploads, type QueuedFile, type UploadTarget } from "@/components/chat/use-uploads";
import { messageBody } from "@/components/chat/use-chat-actions";
import { useShortcutHint } from "@/components/shortcuts/shortcuts-provider";
import { draftKey, formatBarDefault, pushRecentEmoji, readDraft, readFormatBar, subscribeFormatBar, writeDraft, writeFormatBar, writeQueuedFiles, type FormatScope } from "@/lib/chat/client";
import { shortcodeAt, type FormatAction } from "@/lib/chat/compose";
import { pasteAttaches } from "@/lib/chat/files";
import type { FormatKind } from "@/lib/chat/markdown";
import { cleanHref } from "@/lib/chat/rich-text";
import { CHAT_BODY_MAX, type ChatAttachment } from "@/lib/chat/types";
import type { Mention } from "@/lib/mentions";
import { physicalComboMatches, SHORTCUT_BY_ID } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import ArrowUpIcon from "@/public/assets/images/assistant/arrow-up.svg";
import AtIcon from "@/public/assets/images/chat/at.svg";
import AttachIcon from "@/public/assets/images/chat/attach.svg";
import BoldIcon from "@/public/assets/images/chat/bold.svg";
import CodeBlockIcon from "@/public/assets/images/chat/code-block.svg";
import CodeIcon from "@/public/assets/images/chat/code.svg";
import ItalicIcon from "@/public/assets/images/chat/italic.svg";
import LinkIcon from "@/public/assets/images/chat/link.svg";
import BulletsIcon from "@/public/assets/images/chat/list-bullets.svg";
import NumbersIcon from "@/public/assets/images/chat/list-numbers.svg";
import QuoteIcon from "@/public/assets/images/chat/quote.svg";
import CloseIcon from "@/public/assets/images/chat/remove.svg";
import SmileIcon from "@/public/assets/images/chat/smile.svg";
import StrikeIcon from "@/public/assets/images/chat/strikethrough.svg";

const SHORTCODE_OPTIONS = 8;
const NO_FORMATS = new Set<FormatKind>();
const IDLE_CARET: ChatCaret = { text: "", caret: 0, empty: true, focused: false, formats: NO_FORMATS, inCode: false, inCodeBlock: false };

type EmojiLibrary = typeof import("@/lib/chat/emoji");
type Shortcode = { start: number; end: number; query: string };

type Tool = { action: FormatAction; label: string; shortcut: string; Icon: typeof BoldIcon };

const TOOLS: Tool[][] = [
  [
    { action: "bold", label: "Bold", shortcut: "chat-bold", Icon: BoldIcon },
    { action: "italic", label: "Italic", shortcut: "chat-italic", Icon: ItalicIcon },
    { action: "strike", label: "Strikethrough", shortcut: "chat-strike", Icon: StrikeIcon },
  ],
  [{ action: "link", label: "Link", shortcut: "chat-link", Icon: LinkIcon }],
  [
    { action: "bullets", label: "Bulleted list", shortcut: "chat-bullets", Icon: BulletsIcon },
    { action: "numbers", label: "Numbered list", shortcut: "chat-numbers", Icon: NumbersIcon },
  ],
  [
    { action: "code", label: "Code", shortcut: "chat-code", Icon: CodeIcon },
    { action: "codeBlock", label: "Code block", shortcut: "", Icon: CodeBlockIcon },
    { action: "quote", label: "Quote", shortcut: "chat-quote", Icon: QuoteIcon },
  ],
];

const SHORTCUT_ACTIONS = TOOLS.flat().filter((tool) => tool.shortcut);

function subscribeNothing() {
  return () => {};
}

function isMac() {
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

function composing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

export { caretToEnd, chatInputText } from "@/components/chat/chat-input";

export const COMPOSER_INPUT = `[data-chat-composer] ${CHAT_INPUT}`;

export function focusComposer(from: Element | null) {
  const scope = from?.closest("[data-chat-room-pane], [data-chat-thread-pane]") ?? document;
  scope.querySelector<HTMLElement>(COMPOSER_INPUT)?.focus({ preventScroll: true });
}

function useFormatBar(userId: string, scope: FormatScope) {
  const shown = useSyncExternalStore(
    subscribeFormatBar,
    () => readFormatBar(userId, scope),
    () => formatBarDefault(scope),
  );
  return [shown, (next: boolean) => writeFormatBar(userId, scope, next)] as const;
}

function ToolButton({ tool, onRun, phone, active }: { tool: Tool; onRun: (action: FormatAction) => void; phone?: boolean; active: boolean }) {
  const hint = useShortcutHint(tool.shortcut);
  return (
    <Button
      variant="ghost"
      size="none"
      aria-label={tool.label}
      aria-pressed={active}
      title={hint ? `${tool.label} (${hint})` : tool.label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onRun(tool.action)}
      className={cn("aria-pressed:bg-surface-active aria-pressed:text-foreground shrink-0 rounded-md", phone ? "size-11" : "h-[26px] w-7 pointer-coarse:size-11")}
    >
      <tool.Icon aria-hidden className={phone ? "size-4" : "size-3.5"} />
    </Button>
  );
}

function Toolbar({ onRun, active, phone, className }: { onRun: (action: FormatAction) => void; active: Set<FormatKind>; phone?: boolean; className?: string }) {
  return (
    <div role="toolbar" aria-label="Formatting" className={cn("flex items-center gap-px", className)}>
      {TOOLS.map((group, index) => (
        <div key={index} className="flex shrink-0 items-center gap-px">
          {index > 0 && <span aria-hidden className="bg-line-strong mx-1 h-3.5 w-px shrink-0" />}
          {group.map((tool) => (
            <ToolButton key={tool.action} tool={tool} onRun={onRun} phone={phone} active={active.has(tool.action)} />
          ))}
        </div>
      ))}
    </div>
  );
}

function FormatToggle({ shown, onToggle, phone }: { shown: boolean; onToggle: () => void; phone?: boolean }) {
  return (
    <Button
      variant="ghost"
      size="none"
      aria-label="Formatting"
      aria-pressed={shown}
      title={shown ? "Hide formatting" : "Show formatting"}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onToggle}
      className={cn(
        "aria-pressed:bg-surface-active aria-pressed:text-foreground shrink-0 rounded-md px-2 text-[13px] font-medium pointer-coarse:text-[16px]",
        phone ? "h-11 min-w-11" : "h-[30px] pointer-coarse:h-11 pointer-coarse:min-w-11",
      )}
    >
      Aa
    </Button>
  );
}

function LinkForm({ target, onSave, onRemove, onCancel }: { target: LinkTarget; onSave: (href: string, text?: string) => void; onRemove: () => void; onCancel: () => void }) {
  const [text, setText] = useState(target.text);
  const [url, setUrl] = useState(target.href ?? "");
  const address = useRef<HTMLInputElement>(null);
  const href = cleanHref(url);
  const needsText = !target.text;

  useEffect(() => {
    address.current?.focus({ preventScroll: true });
  }, []);

  return (
    <form
      aria-label="Link"
      data-chat-link-form=""
      className="border-line-subtle flex flex-wrap items-center gap-1.5 border-b px-2 py-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (href) onSave(href, needsText ? text.trim() || url.trim() : undefined);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      {needsText && <Input aria-label="Link text" placeholder="Text" value={text} onChange={(event) => setText(event.target.value)} className="h-8 min-w-[8em] flex-1 text-[13px]" />}
      <Input
        ref={address}
        aria-label="Link address"
        placeholder="https://"
        inputMode="url"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        className="h-8 min-w-[10em] flex-[2] text-[13px]"
      />
      <span className="flex shrink-0 items-center gap-1 pointer-coarse:gap-2">
        {target.href && (
          <Button variant="ghost" size="sm" type="button" onClick={onRemove} className="hit">
            Remove
          </Button>
        )}
        <Button variant="ghost" size="sm" type="button" onClick={onCancel} className="hit">
          Cancel
        </Button>
        <Button variant="primary" size="sm" type="submit" disabled={!href} className="hit">
          Save
        </Button>
      </span>
    </form>
  );
}

export function ComposerBox({
  id,
  inputRef,
  value,
  mentions,
  placeholder,
  label,
  scope,
  over,
  composer,
  autoFocus,
  submitVerb = "send",
  actions,
  phoneAction,
  phoneLater,
  phoneLead,
  attach,
  queue,
  queued,
  onPasteFiles,
  onChange,
  onSubmit,
  onKeyDown,
  onBlur,
  roomMention,
  agentMention,
  historyKey,
  conversationId,
}: {
  id: string;
  inputRef: RefObject<ChatInputHandle | null>;
  value: string;
  mentions: Mention[];
  placeholder: string;
  label: string;
  scope: FormatScope;
  over?: boolean;
  composer?: boolean;
  autoFocus?: boolean;
  submitVerb?: "send" | "save";
  actions: ReactNode;
  phoneAction?: ReactNode;
  phoneLater?: ReactNode;
  phoneLead?: ReactNode;
  attach?: ReactNode;
  queue?: ReactNode;
  queued?: boolean;
  onPasteFiles?: (files: File[]) => void;
  onChange: (value: string, mentions: Mention[]) => void;
  onSubmit: () => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onBlur?: () => void;
  roomMention?: boolean;
  agentMention?: boolean;
  historyKey?: string;
  conversationId?: string;
}) {
  const { viewer, emoji: emojiPrefs, subject } = useChat();
  const docSubject = subject && (subject.kind === "task" || subject.kind === "doc") ? subject : null;
  const [shown, setShown] = useFormatBar(viewer.id, scope);
  const [focused, setFocused] = useState(false);
  const [phoneTools, setPhoneTools] = useState(false);
  const [caret, setCaret] = useState<ChatCaret>(IDLE_CARET);
  const [linking, setLinking] = useState<LinkTarget | null>(null);
  const active = focused ? caret.formats : NO_FORMATS;
  const inFence = focused && caret.empty && caret.inCodeBlock;
  const oneRow = Boolean(phoneAction);
  const expanded = !oneRow || focused || value.length > 0 || Boolean(queued);
  const collapsed = oneRow && !expanded;
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [phoneEmojiOpen, setPhoneEmojiOpen] = useState(false);
  const [library, setLibrary] = useState<EmojiLibrary | null>(null);
  const [code, setCode] = useState<Shortcode | null>(null);
  const [codeIndex, setCodeIndex] = useState(0);
  const dismissed = useRef<number | null>(null);
  const codeOptions = useMemo(() => {
    if (!code || !library) return [];
    return library.searchEmoji(code.query, SHORTCODE_OPTIONS).map((item) => ({ emoji: library.withTone(item.emoji, emojiPrefs.tone), name: item.codes[0] }));
  }, [code, library, emojiPrefs.tone]);
  const codeOpen = codeOptions.length > 0;

  function caretMoved(next: ChatCaret) {
    setCaret(next);
    if (!next.focused) return;
    if (!next.empty && window.matchMedia("(max-width: 767px)").matches) setPhoneTools(true);
    if (next.empty && !next.inCode) track(next.text, next.caret);
    else setCode(null);
  }

  function track(text: string, caret: number) {
    const found = shortcodeAt(text, caret);
    if (found && dismissed.current === found.start) return setCode(null);
    if (!found) dismissed.current = null;
    if (code && found && code.start === found.start && code.end === found.end && code.query === found.query) return;
    setCode(found);
    setCodeIndex(0);
    if (found && !library) void import("@/lib/chat/emoji").then(setLibrary).catch(() => undefined);
  }

  function insertEmoji(emoji: string, range?: { start: number; end: number }) {
    const input = inputRef.current;
    if (!input) return;
    pushRecentEmoji(viewer.id, emoji);
    setCode(null);
    input.insert(emoji, range);
  }

  function run(action: FormatAction) {
    const input = inputRef.current;
    if (!input) return;
    if (action !== "link") return input.run(action);
    const target = input.linkTarget();
    if (!target) return;
    const href = target.href ? null : /^(?:https?:\/\/|mailto:)\S+$/i.test(target.text) ? cleanHref(target.text) : null;
    if (href) input.setLink({ from: target.from, to: target.to, href });
    else setLinking(target);
  }

  function closeLink(change?: { href: string | null; text?: string }) {
    const target = linking;
    setLinking(null);
    if (target && change) inputRef.current?.setLink({ from: target.from, to: target.to, ...change });
    else inputRef.current?.focus();
  }

  function mention() {
    inputRef.current?.mention();
  }

  function keyDown(event: KeyboardEvent) {
    if (composing(event)) {
      onKeyDown?.(event);
      return;
    }
    if (codeOpen && code) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setCodeIndex((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + codeOptions.length) % codeOptions.length);
        return;
      }
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        insertEmoji(codeOptions[codeIndex]?.emoji ?? codeOptions[0].emoji, code);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismissed.current = code.start;
        setCode(null);
        return;
      }
    }
    const mac = isMac();
    const mod = mac ? event.metaKey : event.ctrlKey;
    if (mod && !event.altKey) {
      const tool = SHORTCUT_ACTIONS.find((item) => SHORTCUT_BY_ID.get(item.shortcut)?.combos?.some((combo) => physicalComboMatches(combo, event, mac)));
      if (tool) {
        event.preventDefault();
        run(tool.action);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        onSubmit();
        return;
      }
    }
    onKeyDown?.(event);
  }

  function paste(event: ClipboardEvent) {
    if (!onPasteFiles) return false;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!pasteAttaches(Array.from(event.clipboardData?.types ?? []), files.length)) return false;
    event.preventDefault();
    onPasteFiles(files);
    return true;
  }

  function blur(event: FocusEvent<HTMLDivElement>) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setFocused(false);
    setCode(null);
  }

  const iconButton = "size-[30px] shrink-0 rounded-md pointer-coarse:size-11";

  return (
    <div
      className="relative flex flex-col"
      onFocus={() => setFocused(true)}
      onBlur={blur}
    >
      {codeOpen && (
        <ul role="listbox" aria-label="Emoji" className="bg-popover border-line-strong shadow-overlay absolute bottom-full left-0 z-30 mb-1.5 w-[260px] max-w-full rounded-xl border p-1">
          {codeOptions.map((option, index) => (
            <li key={option.emoji} role="option" aria-selected={index === codeIndex}>
              <button
                type="button"
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => code && insertEmoji(option.emoji, code)}
                className={cn("flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px] pointer-coarse:min-h-11", index === codeIndex ? "bg-surface-active" : "hover:bg-surface-hover")}
              >
                <span className="text-[16px] leading-none">{option.emoji}</span>
                <span className="truncate">:{option.name}:</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div
        data-chat-composer={composer ? "" : undefined}
        data-chat-queued={queued ? "" : undefined}
        className={cn(
          "border-line-strong bg-secondary flex flex-col rounded-lg border",
          oneRow && (collapsed ? "max-md:rounded-[22px]" : "max-md:rounded-[18px]"),
          over && "border-danger",
        )}
        onClick={(event) => {
          if (event.target === event.currentTarget) inputRef.current?.focus();
        }}
      >
        {shown && <Toolbar onRun={run} active={active} className="border-line-subtle overflow-x-auto overscroll-contain border-b px-1.5 py-1 max-md:hidden" />}
        {linking && (
          <LinkForm
            key={`${linking.from}-${linking.to}`}
            target={linking}
            onSave={(href, text) => closeLink({ href, text })}
            onRemove={() => closeLink({ href: null })}
            onCancel={() => closeLink()}
          />
        )}
        {phoneTools && !linking && (
          <div className="border-line-subtle flex items-center gap-1 border-b px-2 py-1.5 md:hidden">
            <Button
              variant="primary"
              size="none"
              aria-label="Hide formatting"
              title="Hide formatting"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setPhoneTools(false)}
              className="hit size-[34px] shrink-0 rounded-full"
            >
              <CloseIcon aria-hidden className="size-4" />
            </Button>
            <Toolbar onRun={run} active={active} phone className="min-w-0 flex-1 overflow-x-auto overscroll-contain" />
          </div>
        )}
        <div className="flex items-end gap-2">
          {collapsed && phoneLead && <div className="shrink-0 p-[3px] pr-0 md:hidden">{phoneLead}</div>}
          <div className={cn("min-w-0 flex-1 px-3.5 pt-2.5 pb-1", collapsed && "max-md:py-[9px] max-md:pl-4", collapsed && phoneLead && "max-md:pl-1")}>
            <ChatInput
              id={id}
              handle={inputRef}
              value={value}
              mentions={mentions}
              placeholder={placeholder}
              ariaLabel={label}
              autoFocus={autoFocus}
              roomMention={roomMention}
              agentMention={agentMention}
              viewerId={viewer.id}
              docSubject={docSubject}
              docConversationId={conversationId}
              historyKey={historyKey}
              onChange={onChange}
              onSubmit={onSubmit}
              onBlur={onBlur}
              onKeyDown={keyDown}
              onCaret={caretMoved}
              onPaste={paste}
              onReload={() => setLinking(null)}
              enterKeyHint={submitVerb === "save" ? "done" : "send"}
            />
          </div>
          {collapsed && (
            <div className="flex shrink-0 items-center gap-0.5 p-[3px] pointer-coarse:gap-2 md:hidden">
              <EmojiPopover open={phoneEmojiOpen} onOpenChange={setPhoneEmojiOpen} onPick={(emoji) => insertEmoji(emoji)} trigger>
                <Button variant="ghost" size="none" aria-label="Emoji" title="Emoji" onMouseDown={(event) => event.preventDefault()} className="hit text-soft aria-expanded:text-foreground size-[38px] rounded-full">
                  <SmileIcon aria-hidden className="size-4" />
                </Button>
              </EmojiPopover>
              {phoneAction}
            </div>
          )}
        </div>
        {queue}
        <div className={cn("flex items-center gap-0.5 px-1.5 pt-0.5 pb-1.5 max-md:gap-1 max-md:px-2 max-md:pb-2", collapsed && "max-md:hidden")}>
          <div className={cn("flex min-w-0 flex-1 items-center gap-0.5 max-md:gap-1")}>
            {phoneLead ? (
              <>
                <span className="contents md:hidden">{phoneLead}</span>
                <span className="contents max-md:hidden">{attach}</span>
              </>
            ) : (
              attach
            )}
            <EmojiPopover open={emojiOpen} onOpenChange={setEmojiOpen} onPick={(emoji) => insertEmoji(emoji)} align="start" trigger>
              <Button variant="ghost" size="none" aria-label="Emoji" title="Emoji" onMouseDown={(event) => event.preventDefault()} className={cn(iconButton, "aria-expanded:bg-surface-active aria-expanded:text-foreground")}>
                <SmileIcon aria-hidden className="size-3.5 pointer-coarse:size-[18px]" />
              </Button>
            </EmojiPopover>
            <Button variant="ghost" size="none" aria-label={docSubject ? "Mention someone or a doc" : "Mention someone"} title={docSubject ? "Mention someone or a doc" : "Mention someone"} onMouseDown={(event) => event.preventDefault()} onClick={mention} className={iconButton}>
              <AtIcon aria-hidden className="size-3.5 pointer-coarse:size-[18px]" />
            </Button>
            <span aria-hidden className="bg-line-strong mx-1 h-4 w-px shrink-0 max-md:hidden" />
            <span className="contents max-md:hidden">
              <FormatToggle shown={shown} onToggle={() => setShown(!shown)} />
            </span>
            <span className="contents md:hidden">
              <FormatToggle shown={phoneTools} onToggle={() => setPhoneTools(!phoneTools)} phone />
            </span>
            <span className="flex-1" />
          </div>
          {phoneAction ? (
            <>
              <span className="flex items-center gap-2 md:hidden">
                {phoneLater}
                {phoneAction}
              </span>
              <span className="contents max-md:hidden">{actions}</span>
            </>
          ) : (
            actions
          )}
        </div>
      </div>
      {inFence && (
        <p role="status" className="caption-style text-faint px-1 pt-1 text-right max-md:hidden">
          {isMac() ? "⌘ Enter" : "Ctrl Enter"} to {submitVerb}
        </p>
      )}
    </div>
  );
}

export default function Composer({
  id,
  conversationId,
  parentId,
  placeholder,
  label,
  sendLabel = "Send",
  scope = "room",
  autoFocus,
  disabled,
  restoreOnFailure,
  hideFailure,
  fallbackDraft,
  uploadTo,
  fileRef,
  onSend,
  onSchedule,
  onEditLast,
  onEscape,
  onTyping,
  roomMention,
  agentMention,
}: {
  id: string;
  conversationId: string;
  parentId: string | null;
  placeholder: string;
  label: string;
  sendLabel?: string;
  scope?: FormatScope;
  autoFocus?: boolean;
  disabled?: boolean;
  restoreOnFailure?: boolean;
  hideFailure?: boolean;
  fallbackDraft?: { text: string; mentions: Mention[]; attachments?: ChatAttachment[] } | null;
  uploadTo?: UploadTarget;
  fileRef?: MutableRefObject<((files: File[]) => void) | null>;
  onSend: (text: string, mentions: Mention[], files: ChatAttachment[]) => Promise<string | null>;
  onSchedule?: (text: string, mentions: Mention[], files: ChatAttachment[], sendAt: string) => Promise<string | null>;
  onEditLast?: () => boolean;
  onEscape?: () => void;
  onTyping?: (typing: boolean) => void;
  roomMention?: boolean;
  agentMention?: boolean;
}) {
  const { viewer } = useChat();
  const input = useRef<ChatInputHandle>(null);
  const key = draftKey(viewer.id, conversationId, parentId);
  useFreshDocTitles(viewer.id, parentId ? null : conversationId);
  const [value, setValue] = useState("");
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [scheduleFailure, setScheduleFailure] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const hydrated = useSyncExternalStore(subscribeNothing, () => true, () => false);
  const uploads = useUploads(uploadTo);
  if (hydrated && loaded !== key) {
    const stored = readDraft(key);
    const draft = !stored.text.trim() && fallbackDraft?.text.trim() ? fallbackDraft : stored;
    setLoaded(key);
    setValue(draft.text);
    setMentions(draft.mentions);
    if (fallbackDraft?.attachments?.length) uploads.restore(fallbackDraft.attachments.map(attachmentQueued));
  }
  const { reset: resetUploads, abandon: abandonUploads, add: addFiles, ready: readyUploads } = uploads;
  const uploadKey = useRef(key);
  const picker = useRef<HTMLInputElement>(null);
  const length = value.trim() ? messageBody(value, mentions).length : 0;
  const over = length > CHAT_BODY_MAX;
  const blocked = (!value.trim() && uploads.ready.length === 0) || disabled || over || uploads.uploading || uploads.failed;

  useEffect(() => {
    if (uploadKey.current === key) return;
    uploadKey.current = key;
    resetUploads();
  }, [key, resetUploads]);

  useEffect(() => () => abandonUploads(), [abandonUploads]);

  useEffect(() => {
    writeQueuedFiles(key, readyUploads.map(queuedAttachment));
  }, [key, readyUploads]);

  useEffect(() => () => writeQueuedFiles(key, []), [key]);

  useEffect(() => {
    if (!fileRef) return;
    fileRef.current = disabled ? null : addFiles;
    return () => {
      fileRef.current = null;
    };
  }, [fileRef, addFiles, disabled]);

  useEffect(() => {
    if (!autoFocus || !window.matchMedia("(pointer: fine)").matches) return;
    const timer = window.setTimeout(() => input.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [autoFocus, key]);

  function change(next: string, kept: Mention[]) {
    setValue(next);
    setMentions(kept);
    setFailure(null);
    setScheduleFailure(null);
    writeDraft(key, { text: next, mentions: kept });
    onTyping?.(next.trim().length > 0);
  }

  function send() {
    if (blocked) return;
    const text = value;
    const sent = mentions;
    const files: QueuedFile[] = uploads.take();
    setValue("");
    setMentions([]);
    setFailure(null);
    onTyping?.(false);
    input.current?.focus();
    void onSend(text, sent, files.map(queuedAttachment)).then((error) => {
      if (!error || !restoreOnFailure) return;
      setFailure(error);
      setValue((current) => (current ? current : text));
      setMentions((current) => (current.length ? current : sent));
      uploads.restore(files);
      window.requestAnimationFrame(() => input.current?.caretToEnd());
    });
  }

  function schedule(sendAt: string) {
    if (blocked || !onSchedule) return;
    const text = value;
    const sent = mentions;
    const files: QueuedFile[] = uploads.take();
    const body = messageBody(text, sent);
    setValue("");
    setMentions([]);
    setFailure(null);
    setScheduleFailure(null);
    onTyping?.(false);
    input.current?.focus();
    void onSchedule(text, sent, files.map(queuedAttachment), sendAt).then((error) => {
      if (!error) {
        const stored = readDraft(key);
        if (stored.text && messageBody(stored.text, stored.mentions) === body) writeDraft(key, { text: "", mentions: [] });
        return;
      }
      setScheduleFailure(error);
      setValue((current) => (current ? current : text));
      setMentions((current) => (current.length ? current : sent));
      uploads.restore(files);
      window.requestAnimationFrame(() => input.current?.caretToEnd());
    });
  }

  function attachButton(phone: boolean) {
    if (!uploadTo) return null;
    return (
      <Button
        variant={phone ? "secondary" : "ghost"}
        size="none"
        aria-label="Attach files"
        title="Attach files"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => picker.current?.click()}
        className={cn("hit", phone ? "size-[38px] rounded-full" : "size-[30px] shrink-0 rounded-md pointer-coarse:size-11")}
      >
        <AttachIcon aria-hidden className="size-3.5" />
      </Button>
    );
  }

  function sendButton(phone: boolean) {
    const control = (
      <Button
        variant="primary"
        size="icon"
        aria-label={sendLabel}
        title={`${sendLabel} (Enter)`}
        disabled={blocked}
        onMouseDown={(event) => event.preventDefault()}
        onClick={send}
        className={cn("hit", phone ? "size-[38px] rounded-full" : "w-[34px] pointer-coarse:size-11", !phone && onSchedule && "rounded-r-none pointer-coarse:rounded-lg")}
      >
        <ArrowUpIcon aria-hidden className="size-3.5" />
      </Button>
    );
    if (phone || !onSchedule) return control;
    return (
      <span className="flex items-center">
        {control}
        <SendLaterMenu disabled={blocked} onPick={schedule} />
      </span>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <ComposerBox
        id={id}
        inputRef={input}
        value={value}
        mentions={mentions}
        placeholder={placeholder}
        label={label}
        scope={scope}
        over={over}
        composer
        roomMention={roomMention}
        agentMention={agentMention}
        historyKey={key}
        conversationId={conversationId}
        actions={sendButton(false)}
        phoneAction={sendButton(true)}
        phoneLater={onSchedule ? <SendLaterMenu disabled={blocked} phone onPick={schedule} /> : undefined}
        phoneLead={attachButton(true)}
        attach={attachButton(false)}
        queue={<UploadQueue files={uploads.files} onRemove={uploads.remove} onRetry={uploads.retry} />}
        queued={uploads.files.length > 0}
        onPasteFiles={uploadTo && !disabled ? uploads.add : undefined}
        onChange={change}
        onSubmit={send}
        onBlur={() => onTyping?.(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value === "" && uploads.files.length === 0 && onEscape) {
            event.preventDefault();
            onEscape();
            return;
          }
          if (event.key === "ArrowUp" && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && value === "" && onEditLast?.()) {
            event.preventDefault();
          }
        }}
      />
      {uploadTo && (
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-hidden
          onChange={(event) => {
            const picked = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            uploads.add(picked);
          }}
        />
      )}
      {uploads.notice && (
        <p role="status" className="caption-style text-danger px-1">
          {uploads.notice}
        </p>
      )}
      {over && (
        <p role="status" className="caption-style text-danger px-1">
          Messages can be up to {CHAT_BODY_MAX.toLocaleString("en-GB")} characters. This one is {length.toLocaleString("en-GB")}.
        </p>
      )}
      {scheduleFailure && (
        <p role="alert" className="caption-style text-danger px-1">
          {scheduleFailure}
        </p>
      )}
      {failure && !hideFailure && (
        <p role="alert" className="caption-style text-danger px-1">
          {failure}
        </p>
      )}
    </div>
  );
}
