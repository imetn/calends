import { base } from '../base.ts';
import { dragScroll } from '../drag-scroll.ts';
import type { ReactNode } from 'react';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { currentRoute, go, onRoute } from '../router.ts';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Brain,
  CircleCheck,
  CircleX,
  Clock,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Paperclip,
  RotateCcw,
  Settings2,
  Square,
  SquarePen,
  Wrench,
  X,
} from '../components/ui-icons.tsx';
import { t } from '../../../shared/i18n.ts';
import { FILE_MAX_BYTES, type FileMeta } from '../../../shared/files.ts';
import { localTime } from '../../../shared/format.ts';
import { confirmInOrder, duplicateCreation, type WriteVerification } from '../../../shared/assistant-result.ts';
import { modelDisplayName, type AssistantConfigView, type ErrorKind, type ProviderId } from '../../../shared/ai-providers.ts';
import type { AppState, Subscription } from '../../../shared/types.ts';
import { FileSheet } from '../components/FileSheet.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Group, IconButton, Toolbar } from '../components/ui.tsx';
import { api, getState, refresh } from '../store.ts';
import { copyText, toast } from '../toast.ts';
import { draftKey, writeDraft } from './editor/draft.ts';
import { followAfterScroll, retryHistory, settleTurns } from './assistant-fields.ts';
import { compressImage as compress, renderPdfToImages, setAssistantConfigured, takeHandoff, onDraftCreated, type HandoffReturn } from '../handoff.ts';
import './assistant.css';
import { Streamdown, type Components } from 'streamdown';
import type { Part } from './assistant-chat.ts';
import type { ChatTurn } from './assistant-chat.ts';
import type { Saved } from './assistant-chat.ts';
import {
  discardChat,
  forServer,
  getActiveChat,
  getRunningChat,
  isChatRunning,
  mutateChat,
  newChat,
  runChatTurn,
  selectChat,
  stopAllChats,
  stopChat,
  subscribeAssistant,
} from './assistant-chat.ts';
import { Proposal } from './AssistantProposal.tsx';
import { SetupSheet } from './AssistantSetup.tsx';
import { ImageLightbox, ToolResultWidget } from './AssistantWidgets.tsx';

/** 对话分隔线上的时间：按设置时区，今年的不写年份 */
export const fmtWhen = (iso: string, timeZone: string, today: string): string => localTime(iso, timeZone, { today });

const saveServerChat = (c: Saved) => {
  if (!c.turns.length) return;
  void api(`/api/assistant/chats/${c.id}`, { method: 'PUT', body: JSON.stringify(forServer(c)) }).catch(() => {});
};

function chatTitle(c: Saved): string {
  const firstUser = c.turns.find((x): x is Extract<ChatTurn, { role: 'user' }> => x.role === 'user');
  if (!firstUser) return t('assistant.new');
  const txt = firstUser.text.trim();
  if (txt) return txt;
  return t('assistant.imagesSent', { count: firstUser.imgs || firstUser.images.length || 1 });
}

// ---------- 页面 ----------
export function Assistant({ state, today, onOpen, switcher }: { state: AppState; today: string; onOpen: (s: Subscription) => void; switcher?: ReactNode }) {
  const [cfg, setCfg] = useState<AssistantConfigView | null>(null);
  const [setup, setSetup] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chat, setChatState] = useState<Saved>(() => getActiveChat());
  // 历史对话（服务端）：独立会话列表，只在弹窗中切换，不再拼接在当前对话上方
  const [past, setPast] = useState<Saved[]>([]);
  const [busy, setBusy] = useState(() => isChatRunning(getActiveChat().id));
  const [confirming, setConfirming] = useState(false);
  const confirmingRef = useRef(false);
  const [atBottom, setAtBottom] = useState(true);
  const [returnTo, setReturnTo] = useState<HandoffReturn | null>(null);
  const [previewFile, setPreviewFile] = useState<{ id: string; list: FileMeta[] } | null>(null);
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const openFile = (id: string, list?: FileMeta[]) => {
    const all = state.files ?? [];
    const target = all.find((f) => f.id === id);
    if (!target) return;
    setPreviewFile({ id, list: list?.length ? list : [target] });
  };
  // 侧栏或底栏再点一次「助手」：回到当前对话底部
  const [jump, setJump] = useState(0);
  useEffect(
    () =>
      onRoute(() => {
        if (currentRoute() !== 'assistant') return;
        setAtBottom(true);
        setJump((n) => n + 1);
      }),
    [],
  );
  useEffect(
    () =>
      subscribeAssistant(() => {
        const next = getActiveChat();
        setChatState(next);
        setBusy(isChatRunning(next.id));
      }),
    [],
  );
  const composer = useRef<ComposerHandle>(null);

  useEffect(() => {
    void api<AssistantConfigView>('/api/assistant/config').then(
      (c) => {
        setCfg(c);
        setAssistantConfigured(!!c.configured);
      },
      () => setCfg(null),
    );
  }, []);
  useEffect(() => {
    void api<Saved[]>('/api/assistant/chats').then(
      (list) => setPast(list.filter((c) => c.turns?.length).map((c) => ({ ...c, turns: settleTurns(c.turns) }))),
      () => {},
    );
  }, []);
  // 每轮回复结束后存到服务端（流式过程中不存）；其他设备也能看到
  useEffect(() => {
    if (busy || !chat.turns.length) return;
    const h = setTimeout(() => saveServerChat(chat), 600);
    return () => clearTimeout(h);
  }, [chat, busy]);
  // 别处（新建订阅表单）带着文字、图片或返回信息跳过来：放进输入框；已在助手页时也响应交接路由事件
  useEffect(() => {
    const consume = () => {
      if (currentRoute() !== 'assistant') return;
      const h = takeHandoff();
      if (!h) return;
      composer.current?.prefill(h.text, h.images);
      setReturnTo(h.returnTo ?? null);
    };
    consume();
    return onRoute(consume);
  }, []);

  // 程序滚动落到的位置：滚动事件落在这里的不是用户操作，不会关掉跟随
  const autoY = useRef<number | null>(null);
  // 上一次滚动后的位置（含程序滚动），用来判断用户这次是往上还是往下
  const lastY = useRef(0);
  const streaming = useRef(false);
  useEffect(() => {
    streaming.current = busy;
  }, [busy]);
  const autoScroll = (top: number) => {
    const before = window.scrollY;
    window.scrollTo({ top, behavior: 'instant' });
    lastY.current = window.scrollY;
    // 没动就不会有滚动事件，不留下标记
    autoY.current = window.scrollY !== before ? window.scrollY : null;
  };
  // 独立会话视图：空会话回到顶部，有内容时直接贴底，不再经过旧历史滚动跳转
  useLayoutEffect(() => {
    if (!chat.turns.length) {
      if (window.scrollY > 0) autoScroll(0);
      return;
    }
    if (atBottom) autoScroll(document.documentElement.scrollHeight);
  }, [chat, atBottom, jump]);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    lastY.current = window.scrollY;
    // 横屏贴图后，整块输入区可能比标题下方的空间还高。只滚过底部被挡住的部分。
    const input = panel.current?.querySelector('.as-composer');
    const observer = new ResizeObserver(() => {
      if (!input?.querySelector('.as-atts')) return;
      const overflow = input.getBoundingClientRect().bottom - window.innerHeight;
      if (overflow > 1) autoScroll(window.scrollY + overflow);
    });
    if (input) observer.observe(input);
    const onScroll = () => {
      const el = document.documentElement;
      const y = window.scrollY;
      const gap = el.scrollHeight - y - window.innerHeight;
      const follow = followAfterScroll({ y, last: lastY.current, auto: autoY.current, gap, streaming: streaming.current });
      lastY.current = y;
      autoY.current = null;
      if (follow !== null) setAtBottom(follow);
    };
    // 生成中滚轮往上：直接停止跟随，不依赖滚动事件能否分清是谁滚的
    const onWheel = (e: WheelEvent) => {
      if (streaming.current && e.deltaY < 0) setAtBottom(false);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('wheel', onWheel);
    };
  }, []);

  const rememberChat = (c: Saved) => {
    if (!c.turns.length) return;
    setPast((p) => [c, ...p.filter((x) => x.id !== c.id)]);
    if (!isChatRunning(c.id)) saveServerChat(c);
  };

  const updateChat = (chatId: string, fn: (c: Saved) => Saved) => {
    if (getActiveChat().id === chatId || isChatRunning(chatId)) {
      const updated = mutateChat(chatId, fn);
      if (getActiveChat().id !== chatId) {
        setPast((p) => p.map((x) => (x.id === chatId ? updated : x)));
      }
      return;
    }
    setPast((p) =>
      p.map((x) => {
        if (x.id !== chatId) return x;
        const updated = fn(x);
        saveServerChat(updated);
        return updated;
      }),
    );
  };

  const send = async (text: string, images: string[], history = chat.history, base = chat.turns) => {
    if (busy || (!text.trim() && !images.length)) return;
    setAtBottom(true);
    await runChatTurn({ chat, text, images, history, base, onSaveServer: rememberChat });
  };

  /** 重试 / 重新生成：去掉最后一问一答，用原来的内容和当时的历史再发一次 */
  const retry = () => {
    const i = chat.turns.map((x) => x.role).lastIndexOf('user');
    const u = chat.turns[i];
    if (!u || u.role !== 'user') return;
    void send(u.text, u.images, retryHistory(chat.history, u.at), chat.turns.slice(0, i));
  };

  const setPart = (chatId: string, turnId: string, partId: string, patch: Partial<Extract<Part, { kind: 'proposal' }>>) =>
    updateChat(chatId, (c) => ({
      ...c,
      turns: c.turns.map((x) =>
        x.id === turnId && x.role === 'assistant'
          ? { ...x, parts: x.parts.map((p) => (p.kind === 'proposal' && p.id === partId ? { ...p, ...patch } : p)) }
          : x,
      ),
    }));

  /** 确认草稿：同一个 MCP 工具真正执行；结果作为备注写进历史，模型下一轮就知道已经加上了 */
  const applyProposal = async (turnId: string, p: Extract<Part, { kind: 'proposal' }>) => {
    if (confirmingRef.current) return false;
    confirmingRef.current = true;
    setConfirming(true);
    const chatId = chat.id;
    const retrying = p.state === 'error';
    setPart(chatId, turnId, p.id, { state: 'applying', error: undefined });
    try {
      // Legacy failed creates may already have committed. Read first and require review, never create them twice.
      if (retrying) {
        await refresh();
        const id = p.tool === 'create_subscription' && typeof p.args.id === 'string' ? p.args.id : undefined;
        const existing = id ? getState().subscriptions.find((s) => s.id === id) : undefined;
        if (existing) {
          setPart(chatId, turnId, p.id, { state: 'unverified', subId: existing.id, error: t('assistant.savedUnverified') });
          return false;
        }
      }
      const r = await api<{ subscription?: { id: string; name: string }; verification?: WriteVerification }>('/api/assistant/apply', {
        method: 'POST',
        // 幂等键：同一张卡重复确认（网络重试、多端）时服务端只写一次
        body: JSON.stringify({ tool: p.tool, args: p.args, key: `${chat.id}:${turnId}:${p.id}` }),
      });
      const verified = r.verification?.status === 'verified';
      // 已由助手新建：不再提供回到旧草稿的返回，避免重复添加
      if (p.tool === 'create_subscription') endHandoff();
      setPart(chatId, turnId, p.id, {
        state: verified ? 'applied' : 'unverified',
        subId: r.subscription?.id,
        error: verified ? undefined : t('assistant.savedUnverified'),
      });
      updateChat(chatId, (c) => ({
        ...c,
        history: [
          ...c.history,
          {
            role: 'user',
            content: `[note] The user confirmed ${p.tool} for "${String(p.args.name ?? r.subscription?.name ?? '')}". Saved; read-back ${verified ? 'verified' : 'not verified; check the ledger before retrying'}.`,
          },
        ],
      }));
      try {
        await refresh();
      } catch {
        toast(t('assistant.savedRefreshFailed'));
        return false;
      }
      if (verified) toast(t('assistant.applied'), { id: 'assistant-applied', position: 'top-center' });
      return verified;
    } catch (e) {
      const status = (e as { status?: number }).status;
      const uncertain = status == null || status >= 500;
      setPart(chatId, turnId, p.id, { state: uncertain ? 'unverified' : 'error', error: uncertain ? t('assistant.saveUnknown') : (e as Error).message });
      return false;
    } finally {
      confirmingRef.current = false;
      setConfirming(false);
    }
  };

  /** 全部确认：同一轮的草稿按出现顺序逐张执行（后面的可能依赖前面的，例如先建订阅再加成员） */
  const applyAll = async (turnId: string) => {
    const turn = chat.turns.find((x) => x.id === turnId);
    if (turn?.role !== 'assistant' || !canApplyAll(turn)) return;
    await confirmInOrder(
      turn.parts.filter((p): p is Extract<Part, { kind: 'proposal' }> => p.kind === 'proposal' && (p.state === 'pending' || p.state === 'error')),
      (p) => applyProposal(turnId, p),
    );
  };

  /** 编辑后再添加：用草稿填好新建表单 */
  const editProposal = (turnId: string, p: Extract<Part, { kind: 'proposal' }>) => {
    const after = p.preview.after as Subscription | undefined;
    if (!after?.id || !after.cycle || getState().subscriptions.some((s) => s.id === after.id)) {
      toast(t('mcp.error.staleRecord'));
      return;
    }
    const chatId = chat.id;
    // Start from the validated record, including generated ids, history, contract,
    // settlement, intro, perks and future phases. Do not rebuild from tool input.
    const draft = structuredClone(after);
    onDraftCreated.set(draft, (saved) => {
      setPart(chatId, turnId, p.id, { state: 'applied', subId: saved.id, error: undefined });
      updateChat(chatId, (c) => ({
        ...c,
        history: [
          ...c.history,
          {
            role: 'user',
            content: `[note] The user edited and saved this draft as subscription ${saved.id}. Read the saved record for its current details.`,
          },
        ],
      }));
    });
    endHandoff();
    window.dispatchEvent(new CustomEvent('ledger:add', { detail: draft }));
  };

  /** 新对话：保存当前会话进历史列表，开启独立的新会话；若当前有流式回复则在后台继续 */
  const reset = () => {
    rememberChat(chat);
    selectChat(newChat());
    setAtBottom(true);
  };

  const openHistoryChat = (target: Saved) => {
    if (target.id === chat.id) {
      setHistoryOpen(false);
      return;
    }
    rememberChat(chat);
    selectChat(getRunningChat(target.id) ?? target);
    setAtBottom(true);
    setHistoryOpen(false);
  };

  const removeHistoryChat = (targetId: string) => {
    setPast((p) => p.filter((x) => x.id !== targetId));
    discardChat(targetId);
    if (targetId === chat.id) selectChat(newChat());
    void api(`/api/assistant/chats/${targetId}`, { method: 'DELETE' }).catch(() => {});
  };

  /** 返回进入 AI 助手前的新建订阅弹窗，并恢复离开前的页面与表单草稿 */
  /** 从表单交接过来的：助手的结果取代离开时留下的本地草稿，并不再提供返回 */
  const endHandoff = () => {
    if (returnTo) writeDraft(draftKey(true, ''), undefined);
    setReturnTo(null);
  };

  const backToEditor = () => {
    if (!returnTo) return;
    const { route, draft } = returnTo;
    setReturnTo(null);
    if (route && route !== 'assistant') go(route);
    window.dispatchEvent(new CustomEvent('ledger:add', { detail: draft }));
  };

  const empty = !chat.turns.length;
  const ready = !!cfg?.configured;
  const allChats = (() => {
    const map = new Map<string, Saved>();
    for (const c of past) if (c.turns.length) map.set(c.id, getRunningChat(c.id) ?? c);
    if (chat.turns.length) map.set(chat.id, chat);
    return [...map.values()].sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  })();
  const hasHistory = allChats.length > 0;
  return (
    <>
      <Toolbar
        title={
          returnTo ? (
            <span className="as-title-back">
              <IconButton onClick={backToEditor} title={t('assistant.backToAdd')} aria-label={t('assistant.backToAdd')}>
                <ArrowLeft size={16} />
              </IconButton>
              {t('assistant.title')}
            </span>
          ) : (
            t('assistant.title')
          )
        }
        switcher={switcher}
      >
        <span className="as-tb">
          {hasHistory && (
            <IconButton onClick={() => setHistoryOpen(true)} title={t('assistant.history')} aria-label={t('assistant.history')}>
              <Clock size={16} />
            </IconButton>
          )}
          {!empty && (
            <IconButton onClick={reset} title={t('assistant.new')} aria-label={t('assistant.new')}>
              <SquarePen size={16} />
            </IconButton>
          )}
          <IconButton onClick={() => setSetup(true)} title={t('assistant.settings')} aria-label={t('assistant.settings')}>
            <Settings2 size={16} />
          </IconButton>
        </span>
      </Toolbar>
      <div className="as" ref={panel}>
        <div className="as-scroll">
          <div className="as-col">
            <section className="as-session">
              {empty ? (
                <Welcome ready={ready} cfg={cfg} onSetup={() => setSetup(true)} />
              ) : (
                chat.turns.map((turn, i) =>
                  turn.role === 'user' ? (
                    <UserBubble key={turn.id} turn={turn} onPreviewImage={setPreviewImg} />
                  ) : (
                    <BotMessage
                      key={turn.id}
                      turn={turn}
                      state={state}
                      last={i === chat.turns.length - 1}
                      confirming={confirming}
                      onRetry={retry}
                      onSetup={() => setSetup(true)}
                      onApply={(p) => void applyProposal(turn.id, p)}
                      onEdit={(p) => editProposal(turn.id, p)}
                      onDismiss={(p) => setPart(chat.id, turn.id, p.id, { state: 'dismissed' })}
                      onApplyAll={() => void applyAll(turn.id)}
                      onOpen={(id) => {
                        const s = state.subscriptions.find((x) => x.id === id);
                        if (s) onOpen(s);
                      }}
                      onOpenFile={openFile}
                    />
                  ),
                )
              )}
            </section>
          </div>
        </div>
        {!empty && !atBottom && (
          <IconButton className="as-bottom" onClick={() => setAtBottom(true)} aria-label={t('assistant.toBottom')}>
            <ArrowDown size={16} />
          </IconButton>
        )}
        <Composer
          ref={composer}
          above={empty && ready ? <Suggestions onPick={(x) => (x.send ? void send(x.text, []) : composer.current?.prefill(x.text))} /> : undefined}
          busy={busy}
          disabled={!ready}
          provider={cfg?.provider}
          model={cfg?.model}
          onSend={(text, imgs) => void send(text, imgs)}
          onStop={() => stopChat(chat.id)}
          onSettings={() => setSetup(true)}
          onHistory={hasHistory ? () => setHistoryOpen(true) : undefined}
          onReset={empty ? undefined : reset}
          onPreviewImage={setPreviewImg}
        />
      </div>
      {historyOpen && (
        <Sheet narrow title={t('assistant.history')} onClose={() => setHistoryOpen(false)}>
          <div className="stack">
            <Group>
              <button
                type="button"
                className="cell topup-more"
                onClick={() => {
                  reset();
                  setHistoryOpen(false);
                }}
              >
                <span className="cell-l">{t('assistant.new')}</span>
                <span className="cell-r muted">
                  <SquarePen size={15} />
                </span>
              </button>
            </Group>
            {allChats.length ? (
              <Group>
                {allChats.map((c) => {
                  const running = isChatRunning(c.id);
                  return (
                    <div key={c.id} className="as-history-row">
                      <button type="button" className="as-history-pick" onClick={() => openHistoryChat(c)}>
                        <span className="as-history-main">
                          <span className="as-history-title">{chatTitle(c)}</span>
                          <span className="as-history-meta">
                            {fmtWhen(c.createdAt, state.settings.timezone, today)}
                            {running && <Loader2 size={12} className="spin" />}
                          </span>
                        </span>
                        {c.id === chat.id && <Check size={15} />}
                      </button>
                      <IconButton aria-label={t('assistant.deleteChat')} onClick={() => removeHistoryChat(c.id)}>
                        <X size={14} />
                      </IconButton>
                    </div>
                  );
                })}
              </Group>
            ) : (
              <p className="muted" style={{ textAlign: 'center', padding: '16px 0' }}>
                {t('assistant.historyEmpty')}
              </p>
            )}
          </div>
        </Sheet>
      )}
      {previewFile &&
        createPortal(
          <FileSheet
            id={previewFile.id}
            list={previewFile.list}
            state={state}
            today={today}
            onClose={() => setPreviewFile(null)}
            onOpenSub={(id) => {
              setPreviewFile(null);
              const s = state.subscriptions.find((x) => x.id === id);
              if (s) onOpen(s);
            }}
          />,
          document.body,
        )}
      {previewImg && <ImageLightbox src={previewImg} onClose={() => setPreviewImg(null)} />}
      {setup && (
        <SetupSheet
          cfg={cfg}
          onClose={() => setSetup(false)}
          onSaved={(c) => {
            setCfg(c);
            setAssistantConfigured(!!c.configured);
          }}
          onClearChats={() => {
            stopAllChats();
            setPast([]);
          }}
        />
      )}
    </>
  );
}

// ---------- 空状态（对应 AI Elements 的 ConversationEmptyState）与建议（Suggestions） ----------
export const SUGGESTIONS: Array<{ key: string; send: boolean }> = [
  { key: 'receipt', send: false },
  { key: 'screenshot', send: false },
  { key: 'month', send: true },
  { key: 'hikes', send: true },
];

/** 欢迎语随机轮换一套场景示例；标题与描述都做轻，只作提示 */
export const WELCOME_COUNT = 20;

export function Welcome({ ready, cfg, onSetup }: { ready: boolean; cfg: AssistantConfigView | null; onSetup: () => void }) {
  const [n] = useState(() => Math.floor(Math.random() * WELCOME_COUNT) + 1);
  return (
    <div className="as-welcome">
      <img className="as-orb" src={base('/icons/logo.svg')} alt="" />
      <h2>{t(`assistant.welcome.variants.v${n}.title`)}</h2>
      <p>{t(`assistant.welcome.variants.v${n}.body`)}</p>
      {!ready && cfg && (
        <button className="as-setup-cta" onClick={onSetup}>
          <KeyRound size={16} />
          <span>
            <b>{t('assistant.setup.cta')}</b>
          </span>
        </button>
      )}
    </div>
  );
}

/** 输入框上方一排可横向滑动的建议（窄屏换行） */
export function Suggestions({ onPick }: { onPick: (s: { text: string; send: boolean }) => void }) {
  return (
    <div className="as-suggest" ref={dragScroll}>
      {SUGGESTIONS.map((s) => (
        <button key={s.key} title={t(`assistant.suggest.${s.key}.hint`)} onClick={() => onPick({ text: t(`assistant.suggest.${s.key}.text`), send: s.send })}>
          {t(`assistant.suggest.${s.key}.title`)}
        </button>
      ))}
    </div>
  );
}

// ---------- 消息 ----------
export function UserBubble({ turn, onPreviewImage }: { turn: Extract<ChatTurn, { role: 'user' }>; onPreviewImage?: (src: string) => void }) {
  return (
    <div className="as-user">
      {turn.images.length > 0 && (
        <div className="as-user-imgs">
          {turn.images.map((src, i) => (
            <button
              key={i}
              type="button"
              className="as-user-img-btn"
              onClick={() => onPreviewImage?.(base(src))}
              aria-label={t('assistant.widget.previewImage')}
            >
              <img src={base(src)} alt="" />
            </button>
          ))}
        </div>
      )}
      {!turn.images.length && !!turn.imgs && (
        <div className="as-user-imgnote">
          <ImageIcon size={13} /> {t('assistant.imagesSent', { count: turn.imgs })}
        </div>
      )}
      {turn.text && <div className="as-bubble">{turn.text}</div>}
    </div>
  );
}

export function canApplyAll(turn: Extract<ChatTurn, { role: 'assistant' }>) {
  return (
    turn.status === 'done' &&
    (!turn.outcome || turn.outcome.status === 'complete') &&
    !duplicateCreation(turn.parts.filter((p) => p.kind === 'proposal')) &&
    !turn.parts.some(
      (p) =>
        p.kind === 'proposal' &&
        (p.state === 'unverified' ||
          (p.tool === 'batch_update_subscriptions' &&
            (p.state === 'pending' || p.state === 'error') &&
            Array.isArray(p.args.confirm_history) &&
            p.args.confirm_history.length > 0)),
    )
  );
}

export function BotMessage(props: {
  turn: Extract<ChatTurn, { role: 'assistant' }>;
  state: AppState;
  last: boolean;
  confirming: boolean;
  onRetry?: () => void;
  onSetup: () => void;
  onApply: (p: Extract<Part, { kind: 'proposal' }>) => void;
  onEdit: (p: Extract<Part, { kind: 'proposal' }>) => void;
  onDismiss: (p: Extract<Part, { kind: 'proposal' }>) => void;
  onApplyAll: () => void;
  onOpen: (id: string) => void;
  onOpenFile?: (id: string, list?: FileMeta[]) => void;
}) {
  const { turn } = props;
  const pending = turn.parts.filter((p) => p.kind === 'proposal' && (p.state === 'pending' || p.state === 'error')).length;
  const duplicate = pending > 1 && duplicateCreation(turn.parts.filter((p) => p.kind === 'proposal'));
  const incomplete = turn.outcome && turn.outcome.status !== 'complete';
  const lastText = turn.parts.findLastIndex((p) => p.kind === 'text');
  const lastProposal = turn.parts.findLastIndex((p) => p.kind === 'proposal');
  const text = turn.parts.flatMap((p, i) => (p.kind === 'text' && (!incomplete || i !== lastText) ? [p.text] : [])).join('\n\n');
  const waiting = turn.status === 'streaming' && !turn.parts.length;
  const showApplyAll = pending > 1 && turn.status !== 'streaming';
  const applyAllBar = showApplyAll ? (
    <div key="applyall" className="as-applyall">
      <span>{duplicate ? t('core.insight.dup.title', { names: duplicate }) : t('assistant.card.pendingCount', { count: pending })}</span>
      <button className="btn primary" onClick={props.onApplyAll} disabled={props.confirming || !canApplyAll(turn)}>
        <Check size={14} /> {t('assistant.card.applyAll')}
      </button>
    </div>
  ) : null;
  return (
    <div className="as-bot">
      <div className="as-bot-body">
        {waiting && <Dots />}
        {turn.parts.flatMap((p, i) => {
          if (p.kind === 'reasoning') return [<Reasoning key={i} part={p} live={turn.status === 'streaming' && p.ms == null} />];
          if (p.kind === 'text') return incomplete && i === lastText ? [] : [<Markdown key={i} text={p.text} streaming={turn.status === 'streaming'} />];
          if (p.kind === 'tool') return [<ToolCard key={`tool:${p.id}`} part={p} state={props.state} onOpen={props.onOpen} onOpenFile={props.onOpenFile} />];
          const node = (
            <Proposal
              key={`proposal:${p.id}`}
              part={p}
              siblings={turn.parts.flatMap((x) => (x.kind === 'proposal' ? [{ tool: x.tool, args: x.args }] : []))}
              state={props.state}
              disabled={props.confirming || turn.parts.slice(0, i).some((x) => x.kind === 'proposal' && (x.state === 'error' || x.state === 'unverified'))}
              onApply={() => props.onApply(p)}
              onEdit={() => props.onEdit(p)}
              onDismiss={() => props.onDismiss(p)}
              onOpen={props.onOpen}
              onOpenFile={props.onOpenFile}
            />
          );
          return i === lastProposal && applyAllBar ? [node, applyAllBar] : [node];
        })}
        {incomplete && (
          <div className="as-incomplete" role="status">
            <b>{t(turn.outcome?.status === 'limit' ? 'assistant.outcome.limit' : 'assistant.outcome.partial')}</b>
            <p>{t('assistant.outcome.review')}</p>
            {turn.outcome?.failures.map((f) => (
              <div key={f.id}>
                {t(`mcp.tool.${f.name}`) === `mcp.tool.${f.name}` ? f.name : t(`mcp.tool.${f.name}`)}: {f.error}
              </div>
            ))}
          </div>
        )}
        {turn.status === 'error' && turn.error && <ErrorCard error={turn.error} onRetry={props.onRetry} onSetup={props.onSetup} />}
        {turn.status === 'stopped' && <div className="as-stopped">{t('assistant.stopped')}</div>}
        {props.last && turn.status !== 'streaming' && turn.status !== 'error' && (
          <div className="as-actions">
            {text && (
              <IconButton onClick={() => void copyText(text, t('assistant.copied'))} title={t('assistant.copy')} aria-label={t('assistant.copy')}>
                <Copy size={14} />
              </IconButton>
            )}
            <IconButton onClick={props.onRetry} title={t('assistant.regenerate')} aria-label={t('assistant.regenerate')}>
              <RotateCcw size={14} />
            </IconButton>
          </div>
        )}
      </div>
    </div>
  );
}

export function Dots() {
  return (
    <div className="as-dots" aria-label={t('assistant.thinking')}>
      <i />
      <i />
      <i />
    </div>
  );
}

/** 思考过程（AI Elements Reasoning）：进行中展开并显示流光，结束 1 秒后自动收起成「思考了 N 秒」 */
export function Reasoning({ part, live }: { part: Extract<Part, { kind: 'reasoning' }>; live: boolean }) {
  const [open, setOpen] = useState(live);
  useEffect(() => {
    if (live) return setOpen(true);
    const id = setTimeout(() => setOpen(false), 1000);
    return () => clearTimeout(id);
  }, [live]);
  const secs = Math.max(1, Math.round((part.ms ?? 0) / 1000));
  return (
    <div className={`as-reason ${open ? 'open' : ''}`}>
      <button className="as-reason-h" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Brain size={15} />
        <span className={live ? 'shimmer' : ''}>{live ? t('assistant.thinking') : t('assistant.thought', { count: secs })}</span>
        <ChevronDown size={15} className="chev" />
      </button>
      {open && <div className="as-reason-b">{part.text}</div>}
    </div>
  );
}

/** 工具调用：名称、状态，点开看参数与结果；只读工具完成时内嵌高可读富卡片 */
export function ToolCard({
  part,
  state,
  onOpen,
  onOpenFile,
}: {
  part: Extract<Part, { kind: 'tool' }>;
  state?: AppState;
  onOpen?: (id: string) => void;
  onOpenFile?: (id: string, list?: FileMeta[]) => void;
}) {
  const [open, setOpen] = useState(false);
  // 没有本地化名称的工具（t 原样返回键名）显示工具名本身，不显示 mcp.tool.xxx
  const key = `mcp.tool.${part.name}`;
  const title = t(key) === key ? part.name : t(key);
  const json = (v: unknown) => {
    const s = JSON.stringify(v, null, 2);
    return s.length > 4000 ? `${s.slice(0, 4000)}\n…` : s;
  };
  return (
    <div className={`as-tool ${part.status}`}>
      <button className="as-tool-h" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Wrench size={15} />
        <span className="as-tool-name">{title}</span>
        <span className={`as-pill ${part.status}`}>
          {part.status === 'running' ? <Clock size={13} className="pulse" /> : part.status === 'done' ? <CircleCheck size={13} /> : <CircleX size={13} />}
          {t(`assistant.tool.${part.status}`)}
        </span>
        <ChevronDown size={15} className="chev" />
      </button>
      {state && onOpen && onOpenFile && <ToolResultWidget part={part} state={state} onOpenSub={onOpen} onOpenFile={onOpenFile} />}
      {open && (
        <div className="as-tool-b">
          <small>{t('assistant.tool.input')}</small>
          <pre>{json(part.args)}</pre>
          {part.status !== 'running' && (
            <>
              <small>{part.error ? t('assistant.tool.error') : t('assistant.tool.output')}</small>
              <pre className={part.error ? 'err' : ''}>{part.error ?? json(part.result)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ErrorCard({ error, onRetry, onSetup }: { error: { kind: ErrorKind; message: string }; onRetry?: () => void; onSetup: () => void }) {
  const fixable = error.kind === 'auth' || error.kind === 'config' || error.kind === 'balance';
  return (
    <div className="as-error row" role="alert">
      <CircleAlert size={16} />
      <div>
        <b>{t(`assistant.error.${error.kind}`)}</b>
        <small>{error.message}</small>
        <div className="as-error-acts">
          {onRetry && (
            <button className="btn" onClick={onRetry}>
              <RotateCcw size={14} /> {t('assistant.retry')}
            </button>
          )}
          {fixable && (
            <button className="btn plain" onClick={onSetup}>
              {t('assistant.settings')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 消息正文：Streamdown（AI Elements 用的渲染器），支持表格、标题、引用、代码块、删除线、任务列表等 GFM，
 * 流式输出时自动补全没写完的 Markdown（半张表、没闭合的粗体）。后台不用 Tailwind，样式写在 assistant.css；
 * 关掉它自带的复制 / 下载按钮和外链确认弹窗，外链直接新标签打开。
 */
export const MD_COMPONENTS: Components = {
  table: ({ children }) => (
    <div className="as-table">
      <table>{children}</table>
    </div>
  ),
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  pre: ({ children }) => <pre className="as-pre">{children}</pre>,
  code: ({ className, children }) => <code className={className}>{children}</code>,
};

export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <Streamdown
      className="as-md"
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      parseIncompleteMarkdown
      controls={false}
      linkSafety={{ enabled: false }}
      components={MD_COMPONENTS}
    >
      {text}
    </Streamdown>
  );
}

// ---------- 输入框：文字 + 图片（粘贴、拖拽、选择） ----------
export interface ComposerHandle {
  prefill: (text: string, images?: string[]) => void;
}

const MAX_IMAGES = 8;
const MAX_PDF_PAGES = 2;

export function Composer({
  ref,
  busy,
  disabled,
  provider,
  model,
  onSend,
  onStop,
  onSettings,
  onHistory,
  onReset,
  onPreviewImage,
  above,
}: {
  ref: React.Ref<ComposerHandle>;
  busy: boolean;
  disabled: boolean;
  provider?: ProviderId;
  model?: string;
  onSend: (text: string, images: string[]) => void;
  onStop: () => void;
  onSettings: () => void;
  /** 窄屏工具栏放不下，「历史对话」放在输入框里 */
  onHistory?: () => void;
  /** 有会话时才有：窄屏工具栏放不下，「新对话」放在输入框里 */
  onReset?: () => void;
  onPreviewImage?: (src: string) => void;
  /** 输入框上方的内容（建议） */
  above?: ReactNode;
}) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const pendingFiles = useRef<File[] | null>(null);
  const [drag, setDrag] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  useImperativeHandle(ref, () => ({ prefill }));
  function prefill(s: string, imgs: string[] = []) {
    setText(s);
    if (imgs.length) setImages(imgs.slice(0, MAX_IMAGES));
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(s.length, s.length);
    });
  }
  // 旧浏览器不支持按内容自动增高。配置加载后提示可能换行，侧栏动画也会改变可用宽度。
  const placeholder = disabled ? t('assistant.placeholderSetup') : t('assistant.placeholder');
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || CSS.supports('field-sizing', 'content')) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    let frame = 0;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [text, placeholder]);

  const isPdf = (f: File) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
  const supported = (f: File) => f.type.startsWith('image/') || isPdf(f);
  const addFiles = async (files: Iterable<File>) => {
    const list = [...files];
    if (!list.length) return;
    // 连续粘贴时追加到正在读取的批次，按顺序共用剩余名额。
    if (pendingFiles.current) {
      pendingFiles.current.push(...list);
      return;
    }
    pendingFiles.current = list;
    const room = MAX_IMAGES - images.length;
    const next: string[] = [];
    const notices = new Set<string>();
    const limit = t('assistant.imageLimit', { count: MAX_IMAGES });
    setAttaching(true);
    try {
      for (const f of list) {
        const remaining = room - next.length;
        if (!remaining) {
          notices.add(limit);
          break;
        }
        if (!supported(f)) {
          notices.add(t('assistant.imageFailed'));
          continue;
        }
        try {
          if (!isPdf(f)) {
            next.push(await compress(f));
            continue;
          }
          if (f.size > FILE_MAX_BYTES) {
            notices.add(t('core.file.tooLarge'));
            continue;
          }
          const { images: pages, pages: total } = await renderPdfToImages(f, Math.min(MAX_PDF_PAGES, remaining));
          next.push(...pages);
          if (total > pages.length) {
            notices.add(remaining < MAX_PDF_PAGES ? limit : t('assistant.pdfLimit', { count: MAX_PDF_PAGES }));
          }
        } catch {
          notices.add(t('assistant.imageFailed'));
        }
      }
      if (next.length) setImages((x) => [...x, ...next].slice(0, MAX_IMAGES));
      for (const message of notices) toast(message, { kind: next.length || message === limit ? 'warning' : 'error', position: 'top-center' });
    } finally {
      pendingFiles.current = null;
      setAttaching(false);
    }
  };
  const submit = () => {
    if (busy || disabled || attaching || (!text.trim() && !images.length)) return;
    onSend(text, images);
    setText('');
    setImages([]);
  };

  return (
    <div
      className={`as-composer ${drag ? 'drag' : ''}`}
      onDragOver={(e) => {
        if ([...e.dataTransfer.items].some((i) => i.type.startsWith('image/') || i.type === 'application/pdf')) {
          e.preventDefault();
          setDrag(true);
        }
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        void addFiles(e.dataTransfer.files);
      }}
    >
      {above}
      <div className="as-input">
        {images.length > 0 && (
          <div className="as-atts" ref={dragScroll}>
            {images.map((src, i) => (
              <span key={i} className="as-att">
                <button type="button" className="as-att-btn" onClick={() => onPreviewImage?.(base(src))} aria-label={t('assistant.widget.previewImage')}>
                  <img src={base(src)} alt="" />
                </button>
                <IconButton onClick={() => setImages((x) => x.filter((_, k) => k !== i))} aria-label={t('assistant.removeImage')}>
                  <X size={12} />
                </IconButton>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length && (files.some(supported) || !e.clipboardData.types.includes('text/plain'))) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="as-input-bar">
          <IconButton
            className="as-icon"
            onClick={() => file.current?.click()}
            disabled={disabled || attaching}
            title={t('assistant.addAttachment')}
            aria-label={t('assistant.addAttachment')}
          >
            {attaching ? <Loader2 size={17} className="spin" /> : <Paperclip size={17} />}
          </IconButton>
          <input
            ref={file}
            type="file"
            accept="image/*,application/pdf,.pdf"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) void addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <button className="as-model" onClick={onSettings} title={t('assistant.settings')}>
            {modelDisplayName(provider, model)}
          </button>
          {onHistory && (
            <IconButton className="as-icon m-only" onClick={onHistory} title={t('assistant.history')} aria-label={t('assistant.history')}>
              <Clock size={16} />
            </IconButton>
          )}
          {onReset && (
            <IconButton className="as-icon m-only" onClick={onReset} title={t('assistant.new')} aria-label={t('assistant.new')}>
              <SquarePen size={16} />
            </IconButton>
          )}
          <span className="grow" />
          {busy ? (
            <IconButton className="as-send accent stop" onClick={onStop} title={t('assistant.stop')} aria-label={t('assistant.stop')}>
              <Square size={13} fill="currentColor" />
            </IconButton>
          ) : (
            <IconButton
              className="as-send accent"
              onClick={submit}
              disabled={disabled || attaching || (!text.trim() && !images.length)}
              title={t('assistant.send')}
              aria-label={t('assistant.send')}
            >
              <ArrowUp size={17} />
            </IconButton>
          )}
        </div>
      </div>
      <p className="as-foot">{t('assistant.disclaimer')}</p>
    </div>
  );
}
