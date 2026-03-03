"use client";

import { FormEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";

type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
};

type ScrapeSuccessPageMessage = {
  type: "SCRAPE_SUCCESS";
  data: AmazonScrapeResult[];
};

type ScrapeErrorPageMessage = {
  type: "SCRAPE_ERROR";
  error: string;
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
};

const makeId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const isAmazonScrapeResult = (value: unknown): value is AmazonScrapeResult => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AmazonScrapeResult>;

  return (
    typeof candidate.asin === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.price === "string" &&
    typeof candidate.url === "string"
  );
};

const isScrapeSuccessMessage = (value: unknown): value is ScrapeSuccessPageMessage => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ScrapeSuccessPageMessage>;

  return (
    candidate.type === "SCRAPE_SUCCESS" &&
    Array.isArray(candidate.data) &&
    candidate.data.every(isAmazonScrapeResult)
  );
};

const isScrapeErrorMessage = (value: unknown): value is ScrapeErrorPageMessage => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ScrapeErrorPageMessage>;

  return candidate.type === "SCRAPE_ERROR" && typeof candidate.error === "string";
};

export default function Home() {
  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isExtractingKeywords, setIsExtractingKeywords] = useState(false);
  const [isScraping, setIsScraping] = useState(false);
  const [isConsulting, setIsConsulting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastScrapedItems, setLastScrapedItems] = useState<AmazonScrapeResult[] | null>(null);

  const pendingQueryRef = useRef<string | null>(null);
  const scrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const activeAssistantMessageIdRef = useRef<string | null>(null);

  const isBusy = isExtractingKeywords || isScraping || isConsulting;

  useEffect(() => {
    scrollAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, isExtractingKeywords, isScraping, isConsulting, error]);

  const replaceAssistantMessage = (messageId: string, nextContent: string) => {
    setMessages((prev) =>
      prev.map((message) =>
        message.id === messageId ? { ...message, content: nextContent } : message,
      ),
    );
  };

  const requestConsultantResponse = async (
    userQuery: string,
    scrapedData: AmazonScrapeResult[],
    assistantMessageId: string,
    messageHistory: ChatMessage[],
  ) => {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: userQuery,
        scrapedData,
        messages: messageHistory.map((m) => ({ role: m.role, content: m.content })),
      }),
    });

    if (!response.ok) {
      const fallback = "The consultant API request failed.";
      const text = await response.text();
      throw new Error(text || fallback);
    }

    if (!response.body) {
      const fullText = await response.text();
      replaceAssistantMessage(assistantMessageId, fullText.trim());
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let streamedText = "";

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      streamedText += decoder.decode(value, { stream: true });
      replaceAssistantMessage(assistantMessageId, streamedText);
    }

    streamedText += decoder.decode();
    replaceAssistantMessage(
      assistantMessageId,
      streamedText.trim() || "No recommendation returned.",
    );
  };

  const handleScrapeSuccess = useEffectEvent(async (scrapedData: AmazonScrapeResult[]) => {
    const currentQuery = pendingQueryRef.current;

    if (!currentQuery) {
      return;
    }

    setError(null);
    setLastScrapedItems(scrapedData);
    setIsScraping(false);
    setIsConsulting(true);

    const assistantMessageId = makeId();
    activeAssistantMessageIdRef.current = assistantMessageId;
    setMessages((prev) => [
      ...prev,
      {
        id: assistantMessageId,
        role: "assistant",
        content: "",
      },
    ]);

    try {
      const messagesAtScrapeTime = [
        ...messages,
        { id: assistantMessageId, role: "assistant" as const, content: "" },
      ];
      await requestConsultantResponse(
        currentQuery,
        scrapedData,
        assistantMessageId,
        messagesAtScrapeTime,
      );
    } catch (requestError) {
      const message =
        requestError instanceof Error
          ? requestError.message
          : "Failed to generate consultant recommendation.";

      replaceAssistantMessage(assistantMessageId, `Error: ${message}`);
      setError(message);
    } finally {
      pendingQueryRef.current = null;
      activeAssistantMessageIdRef.current = null;
      setIsConsulting(false);
    }
  });

  const handleScrapeError = useEffectEvent((extensionError: string) => {
    pendingQueryRef.current = null;
    activeAssistantMessageIdRef.current = null;
    setIsScraping(false);
    setIsConsulting(false);
    setLastScrapedItems(null);
    setError(extensionError);
  });

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.source !== window) {
        return;
      }

      if (isScrapeSuccessMessage(event.data)) {
        void handleScrapeSuccess(event.data.data);
        return;
      }

      if (isScrapeErrorMessage(event.data)) {
        handleScrapeError(event.data.error);
      }
    };

    window.addEventListener("message", listener);

    return () => {
      window.removeEventListener("message", listener);
    };
  }, []);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const userMessage = query.trim();

    if (!userMessage || isBusy) {
      return;
    }

    setError(null);
    setLastScrapedItems(null);
    setMessages((prev) => [
      ...prev,
      {
        id: makeId(),
        role: "user",
        content: userMessage,
      },
    ]);
    setQuery("");
    pendingQueryRef.current = userMessage;

    setIsExtractingKeywords(true);

    try {
      const res = await fetch("/api/keywords", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userMessage,
          recentMessages: messages
            .slice(-4)
            .map((m) => ({ role: m.role, content: m.content })),
        }),
      });

      const json = await res.json();

      if (!res.ok) {
        throw new Error(json.error || "Failed to extract search keywords.");
      }

      const searchKeywords = String(json.keywords || userMessage).trim();
      setIsExtractingKeywords(false);
      setIsScraping(true);

      window.postMessage(
        {
          type: "START_SCRAPE",
          query: searchKeywords,
        },
        window.location.origin,
      );
    } catch (err) {
      setIsExtractingKeywords(false);
      const msg =
        err instanceof Error ? err.message : "Failed to extract keywords.";
      setError(msg);
      pendingQueryRef.current = null;
    }
  };

  return (
    <div className="min-h-screen px-4 py-6 sm:px-6 lg:px-8">
      <main className="mx-auto flex h-[calc(100vh-3rem)] w-full max-w-5xl flex-col overflow-hidden rounded-3xl border border-white/10 bg-slate-950/75 shadow-[0_24px_120px_rgba(2,6,23,0.7)] backdrop-blur">
        <header className="border-b border-white/10 px-5 py-4 sm:px-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-medium tracking-[0.18em] text-cyan-300/90 uppercase">
                AI Tech Consultant
              </p>
              <h1 className="mt-1 text-xl font-semibold tracking-tight text-white sm:text-2xl">
                Find the best tech buy, fast
              </h1>
              <p className="mt-2 max-w-2xl text-sm text-slate-300">
                Ask for a product. The extension scouts Amazon listings, then Gemini gives a blunt recommendation.
              </p>
            </div>
            <div className="hidden rounded-2xl border border-white/10 bg-white/5 px-3 py-2 text-right text-xs text-slate-300 sm:block">
              <div className="font-medium text-slate-100">Extension bridge</div>
              <div>window.postMessage</div>
            </div>
          </div>
        </header>

        <section className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          {messages.length === 0 ? (
            <div className="grid h-full place-items-center">
              <div className="max-w-xl rounded-2xl border border-white/10 bg-white/5 p-6 text-left shadow-inner shadow-black/20">
                <p className="text-sm font-medium text-cyan-300">Starter prompts</p>
                <ul className="mt-3 space-y-2 text-sm text-slate-200">
                  <li>Best wireless earbuds under $150 for Android calls</li>
                  <li>Portable monitor for MacBook + Nintendo Switch</li>
                  <li>Budget mechanical keyboard for coding, quiet switches</li>
                </ul>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {messages.map((message) => (
                <article
                  key={message.id}
                  className={`max-w-3xl rounded-2xl border px-4 py-3 shadow-sm ${
                    message.role === "user"
                      ? "ml-auto border-cyan-300/20 bg-cyan-300/10 text-cyan-50"
                      : "border-white/10 bg-white/5 text-slate-100"
                  }`}
                >
                  <p className="mb-2 text-[11px] font-semibold tracking-[0.14em] text-slate-300 uppercase">
                    {message.role === "user" ? "You" : "Consultant"}
                  </p>
                  <div className="text-sm leading-6 [&_a]:text-cyan-300 [&_a]:underline [&_a]:hover:text-cyan-200 [&_a]:break-all">
                    {message.content ? (
                      message.role === "assistant" ? (
                        <ReactMarkdown
                          components={{
                            a: ({ href, children }) => (
                              <a
                                href={href}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {children}
                              </a>
                            ),
                          }}
                        >
                          {message.content.replace(
                            /\[View on Amazon\]\s*:?\s*\(\s*(https:\/\/amazon\.ca\/dp\/[A-Z0-9]+)\s*\)/g,
                            "[View on Amazon]($1)",
                          )}
                        </ReactMarkdown>
                      ) : (
                        <span className="whitespace-pre-wrap">{message.content}</span>
                      )
                    ) : (
                      <span className="inline-flex items-center gap-2 text-slate-400">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" />
                        Drafting recommendation...
                      </span>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}

          {(isExtractingKeywords || isScraping || isConsulting || error || lastScrapedItems) && (
            <div className="mt-5 space-y-3">
              {isExtractingKeywords && (
                <div className="inline-flex items-center gap-3 rounded-full border border-violet-300/20 bg-violet-300/10 px-4 py-2 text-sm text-violet-100">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-violet-300" />
                  Extracting search keywords...
                </div>
              )}

              {isScraping && (
                <div className="inline-flex items-center gap-3 rounded-full border border-amber-300/20 bg-amber-300/10 px-4 py-2 text-sm text-amber-100">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-amber-300" />
                  Scouting deals...
                </div>
              )}

              {isConsulting && !isScraping && (
                <div className="inline-flex items-center gap-3 rounded-full border border-cyan-300/20 bg-cyan-300/10 px-4 py-2 text-sm text-cyan-50">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-300" />
                  Analyzing scraped results...
                </div>
              )}

              {lastScrapedItems && !isScraping && (
                <div className="text-xs text-slate-400">
                  Received {lastScrapedItems.length} scraped item{lastScrapedItems.length === 1 ? "" : "s"} from extension.
                </div>
              )}

              {error && (
                <div className="rounded-xl border border-rose-300/20 bg-rose-300/10 px-4 py-3 text-sm text-rose-100">
                  {error}
                </div>
              )}
            </div>
          )}

          <div ref={scrollAnchorRef} />
        </section>

        <footer className="border-t border-white/10 bg-slate-950/80 px-4 py-4 sm:px-6">
          <form onSubmit={handleSubmit} className="space-y-3">
            <label htmlFor="tech-query" className="sr-only">
              Ask the consultant what to buy
            </label>
            <div className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-white/5 p-3 shadow-inner shadow-black/20 sm:flex-row sm:items-end">
              <textarea
                id="tech-query"
                name="query"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Ask for the best laptop, headphones, SSD, monitor..."
                rows={3}
                disabled={isBusy}
                className="min-h-[92px] flex-1 resize-none rounded-xl border border-white/10 bg-slate-900/80 px-4 py-3 text-sm text-white outline-none ring-0 placeholder:text-slate-500 focus:border-cyan-300/40"
              />
              <button
                type="submit"
                disabled={isBusy || query.trim().length === 0}
                className="inline-flex h-12 items-center justify-center rounded-xl bg-gradient-to-r from-cyan-300 to-emerald-300 px-5 text-sm font-semibold text-slate-950 transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50 sm:min-w-40"
              >
                {isBusy ? "Working..." : "Scout + Advise"}
              </button>
            </div>
            <p className="text-xs text-slate-500">
              This app only consumes the scraped JSON from the Chrome extension. No scraping runs in Next.js.
            </p>
          </form>
        </footer>
      </main>
    </div>
  );
}
