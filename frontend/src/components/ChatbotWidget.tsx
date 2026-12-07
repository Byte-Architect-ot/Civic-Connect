import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  MessageCircle,
  X,
  Send,
  Loader2,
  Bot,
  Paperclip,
  Sparkles,
  Wrench,
  BookOpen,
  ShieldAlert,
  Check,
  XCircle,
  Maximize2,
  Minimize2,
  Plus,
  History,
  Trash2,
} from 'lucide-react';
import {
  apiStreamAiChat,
  apiConfirmAgentHitl,
  apiAnalyzeVisionImage,
  apiGetChatThreads,
  apiGetChatThread,
  apiDeleteChatThread,
} from '../api';

interface Citation {
  docId: string;
  sourceName: string;
  section?: string;
  chunkIndex: number;
  score?: number;
  snippet?: string;
  citation?: string;
}

interface ToolEvent {
  toolName: string;
  status: 'running' | 'success' | 'error';
  summary?: string;
}

interface HitlPrompt {
  runId: string;
  toolName: string;
  toolArgs: Record<string, any>;
  reason: string;
  resolved?: 'approved' | 'rejected';
}

interface ChatMessage {
  id: string;
  sender: 'user' | 'bot';
  text: string;
  imagePreview?: string;
  citations?: Citation[];
  toolEvents?: ToolEvent[];
  hitl?: HitlPrompt;
  metrics?: {
    provider?: string;
    model?: string;
    ttftMs?: number;
    latencyMs?: number;
  };
}

interface ThreadSummary {
  id: string;
  title: string;
  mode: string;
  updatedAt: string;
}

function getOrCreateGuestSessionId(): string {
  const key = 'nagriksetu_guest_chat_session';
  let existing = localStorage.getItem(key);
  if (!existing) {
    existing = `guest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem(key, existing);
  }
  return existing;
}

export const ChatbotWidget: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [showThreads, setShowThreads] = useState(false);
  const [mode, setMode] = useState<'rag' | 'agent'>('agent');
  const [provider, setProvider] = useState<'auto' | 'gemini' | 'ollama'>('auto');

  const [threadId, setThreadId] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [guestSessionId] = useState<string>(() => getOrCreateGuestSessionId());

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      sender: 'bot',
      text: 'Namaste! I am **Setu**, your NagrikSetu AI assistant. Ask me about municipal SLAs, search live civic reports, or upload a hazard photo for instant inspection.',
    },
  ]);
  const [input, setInput] = useState('');
  const [attachedFile, setAttachedFile] = useState<File | null>(null);
  const [attachedPreview, setAttachedPreview] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [statusLabel, setStatusLabel] = useState('');

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isStreaming, statusLabel]);

  const loadThreads = async () => {
    try {
      const res = await apiGetChatThreads(guestSessionId);
      setThreads(res.threads || []);
    } catch {
      // Non-fatal if offline
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadThreads();
    }
  }, [isOpen]);

  const handleNewChat = () => {
    abortRef.current?.abort();
    setThreadId(null);
    setShowThreads(false);
    setMessages([
      {
        id: `welcome_${Date.now()}`,
        sender: 'bot',
        text: 'Started a fresh conversation. How can I assist you with NagrikSetu today?',
      },
    ]);
  };

  const handleSelectThread = async (id: string) => {
    try {
      const res = await apiGetChatThread(id);
      const t = res.thread;
      setThreadId(t.id);
      setMode(t.mode === 'rag' ? 'rag' : 'agent');
      const mapped: ChatMessage[] = (t.messages || [])
        .filter((m: any) => m.role === 'user' || m.role === 'assistant')
        .map((m: any, idx: number) => ({
          id: m._id || `${id}_${idx}`,
          sender: m.role === 'user' ? 'user' : 'bot',
          text: m.content || '',
          citations: m.citations || [],
          metrics: m.metrics,
        }));
      setMessages(mapped.length > 0 ? mapped : [{ id: 'empty', sender: 'bot', text: 'Empty conversation.' }]);
      setShowThreads(false);
    } catch (err) {
      console.error('Failed to load thread:', err);
    }
  };

  const handleDeleteThread = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    try {
      await apiDeleteChatThread(id);
      setThreads((prev) => prev.filter((t) => t.id !== id));
      if (threadId === id) handleNewChat();
    } catch (err) {
      console.error('Failed to delete thread:', err);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setAttachedFile(file);
    const reader = new FileReader();
    reader.onload = (ev) => setAttachedPreview(ev.target?.result as string);
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const clearAttachment = () => {
    setAttachedFile(null);
    setAttachedPreview(null);
  };

  const handleVisionUpload = async (promptText: string, file: File, previewUrl: string | null) => {
    const userMsgId = `u_${Date.now()}`;
    const botMsgId = `b_${Date.now() + 1}`;
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, sender: 'user', text: promptText || 'Analyze attached image', imagePreview: previewUrl || undefined },
      { id: botMsgId, sender: 'bot', text: '' },
    ]);
    setIsStreaming(true);
    setStatusLabel('Inspecting image with Multimodal Vision + RAG...');

    try {
      const res = await apiAnalyzeVisionImage(file, promptText || undefined);
      const a = res.analysis;
      const related = (res.relatedKnowledge || []) as Citation[];

      const markdownSummary = [
        `### Visual Hazard Inspection`,
        `**Title Suggestion:** ${a.suggestedTitle}`,
        `**Category:** ${a.category} • **Priority:** ${a.priority} • **Confidence:** ${Math.round((a.confidence || 0) * 100)}%`,
        ``,
        `${a.visualDescription}`,
        a.safetyHazards?.length
          ? `\n**Safety Hazards:**\n${a.safetyHazards.map((s: string) => `- ${s}`).join('\n')}`
          : '',
        `\n**Recommended Action:** ${a.recommendedAction}`,
      ]
        .filter(Boolean)
        .join('\n');

      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId
            ? {
                ...m,
                text: markdownSummary,
                citations: related,
                metrics: {
                  provider: res.usage?.provider,
                  model: res.usage?.model,
                  latencyMs: res.usage?.latencyMs,
                },
              }
            : m
        )
      );
    } catch (err: any) {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === botMsgId
            ? { ...m, text: `Unable to analyze image: ${err.message || 'Vision service unavailable'}` }
            : m
        )
      );
    } finally {
      setIsStreaming(false);
      setStatusLabel('');
    }
  };

  const handleHitlDecision = async (msgId: string, runId: string, approved: boolean) => {
    setIsStreaming(true);
    setStatusLabel(approved ? 'Executing confirmed action...' : 'Cancelling action...');
    try {
      const res = await apiConfirmAgentHitl({ runId, approved, threadId, provider });
      setMessages((prev) => [
        ...prev.map((m): ChatMessage =>
          m.id === msgId && m.hitl
            ? { ...m, hitl: { ...m.hitl, resolved: approved ? 'approved' : 'rejected' } }
            : m
        ),
        {
          id: `hitl_res_${Date.now()}`,
          sender: 'bot',
          text: res.finalAnswer || (approved ? 'Action completed.' : 'Action cancelled as requested.'),
        },
      ]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        { id: `hitl_err_${Date.now()}`, sender: 'bot', text: `Action error: ${err.message}` },
      ]);
    } finally {
      setIsStreaming(false);
      setStatusLabel('');
    }
  };

  const handleSend = async () => {
    if (isStreaming) return;
    const trimmed = input.trim();
    if (!trimmed && !attachedFile) return;

    if (attachedFile) {
      const fileToSend = attachedFile;
      const previewToSend = attachedPreview;
      setInput('');
      clearAttachment();
      await handleVisionUpload(trimmed, fileToSend, previewToSend);
      return;
    }

    const userMsg: ChatMessage = { id: `u_${Date.now()}`, sender: 'user', text: trimmed };
    const botMsgId = `b_${Date.now() + 1}`;
    setMessages((prev) => [...prev, userMsg, { id: botMsgId, sender: 'bot', text: '', toolEvents: [], citations: [] }]);
    setInput('');
    setIsStreaming(true);
    setStatusLabel(mode === 'agent' ? 'Planning & checking tools...' : 'Retrieving civic knowledge...');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await apiStreamAiChat(
        {
          message: trimmed,
          threadId,
          guestSessionId,
          mode,
          provider,
        },
        {
          onMeta: (data) => {
            if (data.threadId) setThreadId(data.threadId);
          },
          onCitations: (data) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === botMsgId ? { ...m, citations: data.citations || [] } : m))
            );
          },
          onAgentStep: (data) => {
            setStatusLabel(data.message || `Agent ${data.phase}...`);
          },
          onToolStart: (data) => {
            setStatusLabel(`Running tool: ${data.toolName}...`);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === botMsgId
                  ? {
                      ...m,
                      toolEvents: [...(m.toolEvents || []), { toolName: data.toolName, status: 'running' }],
                    }
                  : m
              )
            );
          },
          onToolResult: (data) => {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== botMsgId) return m;
                const updatedTools = (m.toolEvents || []).map((t) =>
                  t.toolName === data.toolName && t.status === 'running'
                    ? { ...t, status: data.status === 'error' ? ('error' as const) : ('success' as const), summary: data.summary }
                    : t
                );
                return { ...m, toolEvents: updatedTools };
              })
            );
          },
          onHitlRequired: (data) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === botMsgId
                  ? {
                      ...m,
                      text:
                        m.text ||
                        `Before I proceed, please review and confirm the following action:`,
                      hitl: {
                        runId: data.runId,
                        toolName: data.toolName,
                        toolArgs: data.toolArgs,
                        reason: data.reason,
                      },
                    }
                  : m
              )
            );
          },
          onToken: (data) => {
            setStatusLabel('');
            setMessages((prev) =>
              prev.map((m) => (m.id === botMsgId ? { ...m, text: m.text + (data.text || '') } : m))
            );
          },
          onDone: (data) => {
            if (data.threadId) setThreadId(data.threadId);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === botMsgId
                  ? {
                      ...m,
                      metrics: {
                        provider: data.provider,
                        model: data.model,
                        ttftMs: data.ttftMs,
                        latencyMs: data.latencyMs,
                      },
                    }
                  : m
              )
            );
            loadThreads();
          },
          onError: (data) => {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === botMsgId
                  ? { ...m, text: m.text || `Error: ${data.message || 'Unable to generate response.'}` }
                  : m
              )
            );
          },
        },
        controller.signal
      );
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === botMsgId
              ? {
                  ...m,
                  text:
                    m.text ||
                    'Sorry, Setu encountered a connection issue. Ensure the backend and Gemini/Ollama provider are configured.',
                }
              : m
          )
        );
      }
    } finally {
      setIsStreaming(false);
      setStatusLabel('');
      abortRef.current = null;
    }
  };

  return (
    <>
      {/* Floating Action Button */}
      <motion.button
        className={`fixed bottom-6 right-6 w-14 h-14 bg-slate-900 text-white rounded-full flex items-center justify-center shadow-lg hover:bg-slate-800 transition-colors z-[100] ${
          isOpen ? 'hidden' : 'flex'
        }`}
        onClick={() => setIsOpen(true)}
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        title="Ask Setu AI Assistant"
      >
        <MessageCircle size={24} />
      </motion.button>

      {/* Chat Window */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 40, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 40, scale: 0.95 }}
            transition={{ duration: 0.2 }}
            className={`fixed bottom-6 right-6 ${
              isExpanded ? 'w-[540px] h-[660px]' : 'w-[385px] h-[540px]'
            } max-h-[85vh] max-w-[calc(100vw-32px)] bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col z-[100] overflow-hidden transition-all`}
          >
            {/* Header */}
            <div className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 bg-slate-700 rounded-full flex items-center justify-center shrink-0">
                  <Bot size={18} />
                </div>
                <div>
                  <div className="flex items-center gap-1.5">
                    <h3 className="font-semibold text-sm leading-none">Setu AI</h3>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-medium">
                      {mode === 'agent' ? 'Agent' : 'RAG'}
                    </span>
                  </div>
                  <p className="text-slate-400 text-[11px] mt-0.5">Hybrid RAG • Vision • MCP</p>
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => setShowThreads((s) => !s)}
                  className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
                  title="Conversation History"
                >
                  <History size={16} />
                </button>
                <button
                  onClick={handleNewChat}
                  className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
                  title="New Conversation"
                >
                  <Plus size={16} />
                </button>
                <button
                  onClick={() => setIsExpanded((e) => !e)}
                  className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors hidden sm:flex"
                  title={isExpanded ? 'Compact view' : 'Expand view'}
                >
                  {isExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                </button>
                <button
                  onClick={() => setIsOpen(false)}
                  className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            {/* Mode & Free Provider Toolbar */}
            <div className="px-3 py-2 bg-slate-100 border-b border-slate-200 flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1 bg-white p-0.5 rounded-lg border border-slate-200">
                <button
                  onClick={() => setMode('agent')}
                  className={`px-2 py-1 rounded-md font-medium flex items-center gap-1 transition-colors ${
                    mode === 'agent' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <Sparkles size={11} />
                  Agent
                </button>
                <button
                  onClick={() => setMode('rag')}
                  className={`px-2 py-1 rounded-md font-medium flex items-center gap-1 transition-colors ${
                    mode === 'rag' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  <BookOpen size={11} />
                  Fast RAG
                </button>
              </div>

              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value as any)}
                className="px-2 py-1 bg-white border border-slate-200 rounded-lg text-slate-700 font-medium outline-none"
                title="Free LLM Provider"
              >
                <option value="auto">Provider: Auto (Free)</option>
                <option value="gemini">Gemini Free Tier</option>
                <option value="ollama">Local Ollama</option>
                <option value="groq">Groq Free Tier</option>
              </select>
            </div>

            {/* Thread Drawer Overlay */}
            {showThreads ? (
              <div className="flex-1 p-3 overflow-y-auto bg-slate-50 space-y-2">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">Recent Threads</span>
                  <button
                    onClick={() => setShowThreads(false)}
                    className="text-xs text-slate-500 hover:text-slate-800"
                  >
                    Back to chat
                  </button>
                </div>
                {threads.length === 0 ? (
                  <p className="text-xs text-slate-400 text-center py-8">No saved threads yet.</p>
                ) : (
                  threads.map((t) => (
                    <div
                      key={t.id}
                      onClick={() => handleSelectThread(t.id)}
                      className={`p-2.5 rounded-xl border cursor-pointer flex items-center justify-between transition-colors ${
                        t.id === threadId
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      <div className="min-w-0 pr-2">
                        <p className="text-xs font-semibold truncate">{t.title}</p>
                        <p className={`text-[10px] ${t.id === threadId ? 'text-slate-300' : 'text-slate-400'}`}>
                          {t.mode.toUpperCase()} • {new Date(t.updatedAt).toLocaleDateString()}
                        </p>
                      </div>
                      <button
                        onClick={(e) => handleDeleteThread(e, t.id)}
                        className="p-1 opacity-60 hover:opacity-100"
                        title="Delete thread"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))
                )}
              </div>
            ) : (
              /* Messages Area */
              <div className="flex-1 p-3.5 overflow-y-auto bg-slate-50 flex flex-col gap-3">
                {messages.map((msg) => (
                  <div key={msg.id} className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`max-w-[90%] px-3.5 py-2.5 rounded-2xl text-sm leading-relaxed ${
                        msg.sender === 'user'
                          ? 'bg-slate-900 text-white rounded-tr-sm'
                          : 'bg-white text-slate-800 border border-slate-200 rounded-tl-sm shadow-xs'
                      }`}
                    >
                      {msg.imagePreview && (
                        <img
                          src={msg.imagePreview}
                          alt="Uploaded attachment"
                          className="w-full max-h-40 object-cover rounded-xl mb-2 border border-slate-700/20"
                        />
                      )}

                      {/* Tool execution badges */}
                      {msg.toolEvents && msg.toolEvents.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-2">
                          {msg.toolEvents.map((te, idx) => (
                            <span
                              key={idx}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                                te.status === 'running'
                                  ? 'bg-amber-50 text-amber-700 border-amber-200'
                                  : te.status === 'error'
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              }`}
                            >
                              <Wrench size={10} />
                              {te.toolName}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Progressive Markdown Body */}
                      {msg.sender === 'bot' ? (
                        <div className="prose prose-sm prose-slate max-w-none break-words [&_p]:my-1 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0.5 [&_h3]:text-sm [&_h3]:font-bold [&_h3]:mt-1 [&_h3]:mb-1 [&_code]:bg-slate-100 [&_code]:px-1 [&_code]:rounded">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>
                            {msg.text || (isStreaming ? '▍' : '')}
                          </ReactMarkdown>
                        </div>
                      ) : (
                        <span>{msg.text}</span>
                      )}

                      {/* HITL Confirmation Card */}
                      {msg.hitl && (
                        <div className="mt-2.5 p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-slate-800">
                          <div className="flex items-center gap-1.5 text-amber-800 font-bold text-xs mb-1">
                            <ShieldAlert size={14} />
                            Confirmation Required: {msg.hitl.toolName}
                          </div>
                          <p className="text-[11px] text-slate-600 mb-1.5">{msg.hitl.reason}</p>
                          <pre className="text-[10px] bg-white p-2 rounded-lg border border-amber-100 overflow-x-auto mb-2">
                            {JSON.stringify(msg.hitl.toolArgs, null, 2)}
                          </pre>
                          {msg.hitl.resolved ? (
                            <span className="text-[11px] font-semibold text-slate-600">
                              Decision: {msg.hitl.resolved.toUpperCase()}
                            </span>
                          ) : (
                            <div className="flex gap-2">
                              <button
                                onClick={() => handleHitlDecision(msg.id, msg.hitl!.runId, true)}
                                disabled={isStreaming}
                                className="flex-1 py-1.5 px-2.5 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center justify-center gap-1 hover:bg-slate-800 disabled:opacity-50"
                              >
                                <Check size={13} /> Approve
                              </button>
                              <button
                                onClick={() => handleHitlDecision(msg.id, msg.hitl!.runId, false)}
                                disabled={isStreaming}
                                className="flex-1 py-1.5 px-2.5 rounded-lg bg-white border border-slate-300 text-slate-700 text-xs font-semibold flex items-center justify-center gap-1 hover:bg-slate-50 disabled:opacity-50"
                              >
                                <XCircle size={13} /> Reject
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Citations */}
                      {msg.citations && msg.citations.length > 0 && (
                        <div className="mt-2 pt-2 border-t border-slate-100 flex flex-wrap gap-1">
                          {msg.citations.map((c, idx) => (
                            <span
                              key={idx}
                              title={c.snippet || c.sourceName}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-medium"
                            >
                              <BookOpen size={9} />
                              {c.docId}#{c.chunkIndex}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Telemetry footer */}
                      {msg.metrics && (msg.metrics.ttftMs || msg.metrics.latencyMs) && (
                        <div className="mt-1.5 text-[10px] text-slate-400 flex items-center gap-2">
                          {msg.metrics.provider && <span>{msg.metrics.provider}</span>}
                          {msg.metrics.ttftMs ? <span>TTFT {msg.metrics.ttftMs}ms</span> : null}
                          {msg.metrics.latencyMs ? <span>Total {msg.metrics.latencyMs}ms</span> : null}
                        </div>
                      )}
                    </div>
                  </div>
                ))}

                {isStreaming && statusLabel && (
                  <div className="flex justify-start">
                    <div className="px-3 py-2 rounded-2xl bg-white text-slate-600 border border-slate-200 rounded-tl-sm flex items-center gap-2 text-xs">
                      <Loader2 size={13} className="animate-spin text-slate-500" />
                      <span>{statusLabel}</span>
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>
            )}

            {/* Attachment Preview Bar */}
            {attachedPreview && (
              <div className="px-3 py-2 bg-slate-100 border-t border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <img src={attachedPreview} alt="preview" className="w-9 h-9 rounded-lg object-cover border border-slate-300" />
                  <span className="text-xs text-slate-600 font-medium truncate max-w-[220px]">{attachedFile?.name}</span>
                </div>
                <button onClick={clearAttachment} className="text-slate-400 hover:text-rose-500">
                  <X size={15} />
                </button>
              </div>
            )}

            {/* Input Area */}
            <div className="p-3 bg-white border-t border-slate-200">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={handleFileChange}
              />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isStreaming}
                  className="w-9 h-9 rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200 flex items-center justify-center shrink-0 transition-colors disabled:opacity-50"
                  title="Attach hazard photo / screenshot for Vision analysis"
                >
                  <Paperclip size={16} />
                </button>
                <input
                  type="text"
                  className="flex-1 px-3.5 py-2 bg-slate-100 border border-transparent focus:bg-white focus:border-slate-300 rounded-full text-sm outline-none transition-all"
                  placeholder={attachedFile ? 'Add vision instructions (optional)...' : 'Ask Setu anything...'}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSend()}
                />
                <button
                  onClick={handleSend}
                  disabled={(!input.trim() && !attachedFile) || isStreaming}
                  className="w-9 h-9 bg-slate-900 text-white rounded-full flex items-center justify-center hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
                >
                  <Send size={15} />
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
