"use client";

import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";

import { readErrorMessage, safeParseJson } from "@/lib/http";
import {
  isAmazonScrapeResult,
  isRedditSentimentResponse,
  type AmazonScrapeResult,
  type RedditSentimentResponse,
} from "@/lib/pipeline/types";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
};

type IconName =
  | "arrow"
  | "check"
  | "close"
  | "message"
  | "menu"
  | "new"
  | "shield"
  | "spark"
  | "spinner";

const STARTER_PROMPTS = [
  {
    category: "Workstation",
    prompt: "Find me a quiet laptop under $1,800 for coding and occasional 3D work",
  },
  {
    category: "Compare",
    prompt: "Compare the best OLED laptops for travel, battery life, and photo editing",
  },
  {
    category: "Audio",
    prompt: "Best wireless earbuds under $150 with clear Android call quality",
  },
  {
    category: "Desk setup",
    prompt: "Recommend a portable monitor for a MacBook and Nintendo Switch",
  },
] as const;

const AppIcon = ({ name, size = 16 }: { name: IconName; size?: number }) => {
  const paths = {
    arrow: <><path d="M5 12h14" /><path d="m13 6 6 6-6 6" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    close: <><path d="m6 6 12 12" /><path d="M18 6 6 18" /></>,
    message: <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />,
    menu: <><path d="M4 7h16" /><path d="M4 12h16" /><path d="M4 17h16" /></>,
    new: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
    shield: <><path d="M12 22s8-3 8-10V5l-8-3-8 3v7c0 7 8 10 8 10Z" /><path d="m9 12 2 2 4-4" /></>,
    spark: <path d="m12 3 1.3 4.1a5 5 0 0 0 3.3 3.3L21 12l-4.4 1.6a5 5 0 0 0-3.3 3.3L12 21l-1.3-4.1a5 5 0 0 0-3.3-3.3L3 12l4.4-1.6a5 5 0 0 0 3.3-3.3Z" />,
    spinner: <><path d="M21 12a9 9 0 1 1-6.2-8.6" /><path d="M21 3v6h-6" /></>,
  } satisfies Record<IconName, React.ReactNode>;

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
};

type YouTubeReviewResponse = {
  has_signal: boolean;
  matched_model?: string | null;
  video_title?: string | null;
  video_url?: string | null;
  channel_name?: string | null;
  reviewer_consensus?: string | null;
  specific_flaw?: string | null;
  reviewer_sentiment_score?: number | null;
};

type ProductSignalEntry = {
  product: AmazonScrapeResult;
  fusionParagraph?: string;
  debugParagraphs?: string[];
};

const makeId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const isYouTubeReviewResponse = (
  value: unknown,
): value is YouTubeReviewResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<YouTubeReviewResponse>;

  return (
    typeof candidate.has_signal === "boolean" &&
    (candidate.matched_model === undefined ||
      candidate.matched_model === null ||
      typeof candidate.matched_model === "string") &&
    (candidate.video_title === undefined ||
      candidate.video_title === null ||
      typeof candidate.video_title === "string") &&
    (candidate.video_url === undefined ||
      candidate.video_url === null ||
      typeof candidate.video_url === "string") &&
    (candidate.channel_name === undefined ||
      candidate.channel_name === null ||
      typeof candidate.channel_name === "string") &&
    (candidate.reviewer_consensus === undefined ||
      candidate.reviewer_consensus === null ||
      typeof candidate.reviewer_consensus === "string") &&
    (candidate.specific_flaw === undefined ||
      candidate.specific_flaw === null ||
      typeof candidate.specific_flaw === "string") &&
    (candidate.reviewer_sentiment_score === undefined ||
      candidate.reviewer_sentiment_score === null ||
      (typeof candidate.reviewer_sentiment_score === "number" &&
        Number.isFinite(candidate.reviewer_sentiment_score)))
  );
};

const extractAmazonAsins = (content: string): string[] => {
  const regex = /https:\/\/amazon\.ca\/dp\/([A-Z0-9]{10})/gi;
  const matches: string[] = [];
  const seen = new Set<string>();
  let match = regex.exec(content);

  while (match) {
    const asin = match[1].toUpperCase();

    if (!seen.has(asin)) {
      seen.add(asin);
      matches.push(asin);
    }

    match = regex.exec(content);
  }

  return matches;
};

const selectRecommendedProducts = (
  assistantContent: string,
  scrapedData: AmazonScrapeResult[],
): AmazonScrapeResult[] => {
  const byAsin = new Map(scrapedData.map((item) => [item.asin.toUpperCase(), item]));
  const asins = extractAmazonAsins(assistantContent);
  const recommended: AmazonScrapeResult[] = [];

  for (const asin of asins) {
    const product = byAsin.get(asin);
    if (product) {
      recommended.push(product);
    }
    if (recommended.length === 3) {
      break;
    }
  }

  if (recommended.length > 0) {
    return recommended;
  }

  return scrapedData.slice(0, 3);
};

const REDDIT_SPEC_STOP_PATTERN =
  /^(?:rtx|gtx|intel|amd|nvidia|geforce|core|ryzen|windows|ssd|ram|ddr\d|wi-?fi|bluetooth|ips|oled|mini-?led|uhd|qhd|fhd|wqxga|\d{2,3}hz|\d+(?:gb|tb)|backlit|rgb|\d{3,4}p)$/i;

const REDDIT_DROP_TOKENS = new Set([
  "amazon", "bundle", "computer", "desktop", "fhd", "gaming", "geforce",
  "inch", "inches", "laptop", "new", "notebook", "pc", "qhd", "screen",
  "series", "wqxga", "with", "for", "the", "and",
]);

const sanitizeTitleForReddit = (title: string): string => {
  const cleaned = title
    .replace(/[\[\]()|,:]+/g, " ")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const tokens = cleaned.split(" ");
  const kept: string[] = [];

  for (const raw of tokens) {
    const bare = raw.replace(/^[.,]+|[.,]+$/g, "");
    const lower = bare.toLowerCase();
    if (!lower) continue;
    if (REDDIT_SPEC_STOP_PATTERN.test(lower)) break;
    if (REDDIT_DROP_TOKENS.has(lower)) continue;
    if (/^\d+(?:gb|tb)$/i.test(lower)) break;
    if (/^\d{2,3}hz$/i.test(lower)) break;
    if (/^\d{3,4}p$/i.test(lower)) break;
    if (kept.some((k) => k.toLowerCase() === lower)) continue;
    kept.push(bare);
    if (kept.length >= 6) break;
  }

  const result = kept.join(" ").trim();
  return result.slice(0, 150) || title.slice(0, 150);
};

const hasUsableRedditSignal = (signal: RedditSentimentResponse): boolean =>
  signal.has_signal ||
  Boolean(signal.summary_paragraph?.trim()) ||
  signal.top_complaints.length > 0 ||
  signal.matched_posts >= 2;

const hasUsableYouTubeSignal = (signal: YouTubeReviewResponse): boolean =>
  signal.has_signal &&
  Boolean(signal.reviewer_consensus?.trim()) &&
  Boolean(signal.specific_flaw?.trim());

const clampSentimentScore = (value: number): number =>
  Math.max(1, Math.min(10, Math.round(value)));

const normalizeSentence = (value: string | null | undefined): string => {
  const cleaned = value?.replace(/\s+/g, " ").trim() ?? "";
  if (!cleaned) {
    return "";
  }

  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
};

const stripTrailingPunctuation = (value: string): string =>
  value.trim().replace(/[.!?]+$/g, "");

const lowerCaseFirst = (value: string): string =>
  value ? value.charAt(0).toLowerCase() + value.slice(1) : value;

const isMeaningfulYouTubeFlaw = (value: string | null | undefined): boolean => {
  const cleaned = value?.trim() ?? "";
  return (
    Boolean(cleaned) &&
    !/^No single recurring reviewer complaint stood out/i.test(cleaned)
  );
};

const splitList = (items: string[]): string => {
  if (items.length === 0) {
    return "";
  }
  if (items.length === 1) {
    return items[0];
  }
  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
};

const stripIssueFraming = (value: string): string =>
  value
    .replace(
      /^(?:the\s+)?(?:main|biggest|only)\s+(?:issue|problem|warning|red flag|heads-up)\s+(?:is|was)\s+/i,
      "",
    )
    .replace(/^(?:reviewers?|owners?)\s+(?:flag|mention|say|noted?)\s+/i, "")
    .replace(/^(?:there\s+(?:is|are)\s+)/i, "")
    .trim();

const extractPositiveLead = (value: string | null | undefined): string => {
  const cleaned = stripIssueFraming(value?.replace(/\s+/g, " ").trim() ?? "");
  if (!cleaned) {
    return "";
  }

  const [positiveClause] = cleaned.split(/\b(?:but|however|although|though|except|aside from)\b/i);
  return normalizeSentence((positiveClause || cleaned).trim());
};

const casualizeRedditComplaint = (complaint: string): string => {
  const cleaned = lowerCaseFirst(stripTrailingPunctuation(complaint));
  if (!cleaned) {
    return "";
  }
  if (/build quality|reliability/i.test(cleaned)) {
    return "some build-quality and reliability question marks";
  }
  if (/battery/i.test(cleaned)) {
    return "battery life being more okay than amazing";
  }
  if (/fan|coil whine/i.test(cleaned)) {
    return "the fans getting pretty loud under load";
  }
  if (/overheat|temps?|thermal/i.test(cleaned)) {
    return "it running hot when you really lean on it";
  }
  if (/software|driver|bios|firmware/i.test(cleaned)) {
    return "some driver and software weirdness";
  }
  if (/display|screen|ghosting|flicker|dead pixels?/i.test(cleaned)) {
    return "a few display quirks";
  }
  return cleaned;
};

const formatComplaintList = (complaints: string[]): string =>
  splitList(
    complaints
      .slice(0, 2)
      .map(casualizeRedditComplaint)
      .filter(Boolean),
  );

const isSevereIssue = (value: string): boolean =>
  /\b(motherboard|mobo|fried|frying|dead|dying|failure|failing|failed|defect|rma|unusable|broken|breaks?|hinge.*break|thermal throttling|throttling.*kills performance|shutdowns?|bsod|crashes constantly|artifacting)\b/i.test(
    value,
  );

const casualizeIssueText = (value: string): string => {
  const cleaned = lowerCaseFirst(stripTrailingPunctuation(stripIssueFraming(value)));
  if (!cleaned) {
    return "";
  }
  if (/burn-?in/i.test(cleaned)) {
    return "the standard OLED burn-in risk over the long haul";
  }
  if (/pwm|flicker/i.test(cleaned)) {
    return "some PWM flicker if your eyes are sensitive to it";
  }
  if (/fingerprints?/i.test(cleaned)) {
    return "it picking up fingerprints pretty quickly";
  }
  if (/\bheavy|weight\b/i.test(cleaned)) {
    return "it being a little on the heavier side";
  }
  if (/expensive|premium price|price tag|razer tax|costs?\b/i.test(cleaned)) {
    return "the usual premium price tag";
  }
  if (/battery|drain/i.test(cleaned)) {
    return "battery life being more okay than amazing";
  }
  if (/fan|noisy|loud|coil whine/i.test(cleaned)) {
    return "the fans getting loud when you push it";
  }
  if (/overheat|runs hot|thermals?/i.test(cleaned)) {
    return "it running warm under load";
  }
  if (/driver|software|bios|firmware/i.test(cleaned)) {
    return "some software and driver weirdness";
  }
  if (/build quality|reliability/i.test(cleaned)) {
    return "a few long-term build and reliability question marks";
  }
  return cleaned;
};

const buildPositiveVibeSentence = (
  score: number | null,
  hasReddit: boolean,
  hasYouTube: boolean,
): string => {
  if (score === null) {
    return hasReddit && hasYouTube
      ? "People on YouTube and Reddit seem pretty into this one overall."
      : hasYouTube
        ? "Reviewers seem pretty into this one overall."
        : "Reddit owners seem pretty into this one overall.";
  }
  if (score >= 8) {
    return hasReddit && hasYouTube
      ? "People on YouTube and Reddit make this sound like an absolute beast."
      : hasYouTube
        ? "Reviewers make this sound like an absolute beast."
        : "Reddit owners make this sound like a seriously strong pick.";
  }
  if (score >= 6) {
    return hasReddit && hasYouTube
      ? "Across YouTube and Reddit, the vibe is that this is a seriously solid machine."
      : hasYouTube
        ? "The reviewer vibe is that this is a seriously solid machine."
        : "The Reddit vibe is that this is a seriously solid machine.";
  }
  return hasReddit && hasYouTube
    ? "Even with the trade-offs, YouTube and Reddit still see real upside here."
    : hasYouTube
      ? "Even with the trade-offs, reviewers still see real upside here."
      : "Even with the trade-offs, Reddit still sees real upside here.";
};

const buildIssueSentence = (
  youtubeFlaw: string,
  redditComplaintList: string,
): string => {
  const severeNotes: string[] = [];
  const minorNotes: string[] = [];

  if (youtubeFlaw) {
    if (isSevereIssue(youtubeFlaw)) {
      severeNotes.push(`reviewers keep flagging ${lowerCaseFirst(stripTrailingPunctuation(stripIssueFraming(youtubeFlaw)))}`);
    } else {
      minorNotes.push(`reviewers mention ${casualizeIssueText(youtubeFlaw)}`);
    }
  }

  if (redditComplaintList) {
    minorNotes.push(`a few Reddit threads mention ${redditComplaintList}`);
  }

  if (severeNotes.length > 0) {
    const severeText = splitList(severeNotes);
    if (minorNotes.length > 0) {
      return `The only real red flag is ${severeText}. Outside of that, the normal heads-up stuff is ${splitList(minorNotes)}.`;
    }
    return `The only real red flag is ${severeText}.`;
  }

  if (minorNotes.length > 0) {
    return `The only real heads-up is ${splitList(minorNotes)}.`;
  }

  return "";
};

const buildSourceLinks = (
  reddit?: RedditSentimentResponse,
  youtube?: YouTubeReviewResponse,
): string => {
  const links: string[] = [];

  if (youtube?.video_url) {
    links.push(`[watch review](${youtube.video_url})`);
  }
  if (reddit?.top_post_url) {
    links.push(`[community discussion](${reddit.top_post_url})`);
  }

  return links.length > 0 ? ` (${links.join(", ")})` : "";
};

const formatRedditParagraph = (payload: RedditSentimentResponse): string => {
  const {
    sentiment_score: score,
    top_complaints: complaints,
    summary_paragraph: backendSummary,
    top_post_url: postUrl,
  } = payload;

  const lead =
    extractPositiveLead(backendSummary) ||
    buildPositiveVibeSentence(clampSentimentScore(score), true, false);
  const issueSentence = buildIssueSentence("", formatComplaintList(complaints));
  const sentences = [lead, issueSentence].filter(Boolean);
  let paragraph = sentences.join(" ").trim();

  if (postUrl) {
    paragraph += ` ([community discussion](${postUrl}))`;
  }

  return paragraph;
};

const formatYouTubeParagraph = (payload: YouTubeReviewResponse): string => {
  const consensus = payload.reviewer_consensus?.trim();
  const flaw = payload.specific_flaw?.trim();

  if (!consensus && !flaw) {
    return "";
  }

  const lead =
    extractPositiveLead(consensus) ||
    buildPositiveVibeSentence(
      payload.reviewer_sentiment_score ?? null,
      false,
      true,
    );
  const issueSentence = buildIssueSentence(flaw ?? "", "");
  let paragraph = [lead, issueSentence].filter(Boolean).join(" ").trim();

  if (payload.video_url) {
    paragraph += ` ([watch review](${payload.video_url}))`;
  }

  return paragraph;
};

const computeFusionSentimentScore = (
  reddit?: RedditSentimentResponse,
  youtube?: YouTubeReviewResponse,
): number | null => {
  const redditScore =
    reddit && hasUsableRedditSignal(reddit) ? clampSentimentScore(reddit.sentiment_score) : null;
  const youtubeScore =
    youtube && hasUsableYouTubeSignal(youtube)
      ? clampSentimentScore(youtube.reviewer_sentiment_score ?? 6)
      : null;

  if (youtubeScore !== null && redditScore !== null) {
    return clampSentimentScore(youtubeScore * 0.75 + redditScore * 0.25);
  }

  return youtubeScore ?? redditScore;
};

const formatSentimentFusionParagraph = (
  reddit?: RedditSentimentResponse,
  youtube?: YouTubeReviewResponse,
): string => {
  const hasReddit = Boolean(reddit && hasUsableRedditSignal(reddit));
  const hasYouTube = Boolean(youtube && hasUsableYouTubeSignal(youtube));

  if (hasReddit && !hasYouTube && reddit) {
    return formatRedditParagraph(reddit);
  }
  if (hasYouTube && !hasReddit && youtube) {
    return formatYouTubeParagraph(youtube);
  }
  if (!hasReddit && !hasYouTube) {
    return "";
  }

  const reviewConsensus = normalizeSentence(youtube?.reviewer_consensus);
  const youtubeFlaw = youtube?.specific_flaw?.trim() ?? "";
  const redditComplaintList = formatComplaintList(reddit?.top_complaints ?? []);
  const fusionScore = computeFusionSentimentScore(reddit, youtube);
  const lead =
    extractPositiveLead(reviewConsensus) ||
    buildPositiveVibeSentence(fusionScore, hasReddit, hasYouTube);
  const hypeSentence = buildPositiveVibeSentence(fusionScore, hasReddit, hasYouTube);
  const issueSentence = buildIssueSentence(
    isMeaningfulYouTubeFlaw(youtubeFlaw) ? youtubeFlaw : "",
    redditComplaintList,
  );
  const sentences = [
    lead,
    hypeSentence !== lead ? hypeSentence : "",
    issueSentence,
  ].filter(Boolean);

  let paragraph = sentences.join(" ").replace(/\s+/g, " ").trim();
  if (!paragraph) {
    return "";
  }

  paragraph += buildSourceLinks(reddit, youtube);
  return paragraph;
};

const appendProductSignalSections = (
  recommendationText: string,
  entries: ProductSignalEntry[],
): string => {
  let result = recommendationText;
  const orphaned: string[] = [];

  for (const entry of entries) {
    const blocks: string[] = [];
    if (entry.fusionParagraph) {
      blocks.push(`> **Word on the street:** ${entry.fusionParagraph}`);
    }
    if (entry.debugParagraphs && entry.debugParagraphs.length > 0) {
      blocks.push(...entry.debugParagraphs.map((paragraph) => `> **Debug:** ${paragraph}`));
    }
    if (blocks.length === 0) continue;

    const asin = entry.product.asin.toUpperCase();
    const block = `\n\n${blocks.join("\n\n")}`;

    const linkPattern = new RegExp(
      `(\\[View on Amazon\\]\\(https:\\/\\/amazon\\.ca\\/dp\\/${asin}\\))`,
      "i",
    );

    if (linkPattern.test(result)) {
      result = result.replace(linkPattern, `$1${block}`);
    } else {
      const shortName = sanitizeTitleForReddit(entry.product.title);
      orphaned.push(`**${shortName}**\n\n${blocks.join("\n\n")}`);
    }
  }

  if (orphaned.length > 0) {
    result = [result, "", "---", "", ...orphaned].join("\n");
  }

  return result;
};

/* ------------------------------------------------------------------ */
/* Agent stream (/api/agent) — custom data-part contract                */
/* ------------------------------------------------------------------ */

type AgentActivityPhase =
  | "thinking"
  | "keywords"
  | "scraping"
  | "reviews"
  | "consulting";

type AgentActivityEvent = {
  kind: "activity";
  phase: AgentActivityPhase;
  label: string;
};

type AgentProductsEvent = {
  kind: "products";
  keywords: string;
  products: AmazonScrapeResult[];
};

type AgentReviewEvent = {
  kind: "review";
  asin: string | null;
  title: string;
  reddit: RedditSentimentResponse | null;
  youtube: YouTubeReviewResponse | null;
};

type AgentEvent = AgentActivityEvent | AgentProductsEvent | AgentReviewEvent;

const dedupeProductsByAsin = (products: AmazonScrapeResult[]): AmazonScrapeResult[] => {
  const seen = new Set<string>();
  const unique: AmazonScrapeResult[] = [];

  for (const product of products) {
    const key = product.asin.toUpperCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(product);
  }

  return unique;
};

const TOOL_ACTIVITY_LABELS: Record<string, string> = {
  search_products: "Searching Amazon...",
  refine_search: "Refining the search...",
  get_review_signals: "Checking Reddit + YouTube reviews...",
  compare_products: "Comparing the shortlist...",
};

const isAgentActivityPhase = (value: unknown): value is AgentActivityPhase =>
  value === "thinking" ||
  value === "keywords" ||
  value === "scraping" ||
  value === "reviews" ||
  value === "consulting";

const isAgentEvent = (value: unknown): value is AgentEvent => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as { kind?: unknown };

  if (candidate.kind === "activity") {
    const activity = value as Partial<AgentActivityEvent>;
    return isAgentActivityPhase(activity.phase) && typeof activity.label === "string";
  }

  if (candidate.kind === "products") {
    const products = value as Partial<AgentProductsEvent>;
    return (
      typeof products.keywords === "string" &&
      Array.isArray(products.products) &&
      products.products.every(isAmazonScrapeResult)
    );
  }

  if (candidate.kind === "review") {
    const review = value as Partial<AgentReviewEvent>;
    return (
      (review.asin === null || typeof review.asin === "string") &&
      typeof review.title === "string" &&
      (review.reddit === null || isRedditSentimentResponse(review.reddit)) &&
      (review.youtube === null || isYouTubeReviewResponse(review.youtube))
    );
  }

  return false;
};

/**
 * Turns streamed review events into the "Word on the street" blocks the message
 * renderer already understands. The 75/25 YouTube/Reddit blend used for the copy
 * lives in formatSentimentFusionParagraph and is unchanged.
 */
const buildProductSignalEntries = (
  reviewEvents: AgentReviewEvent[],
  products: AmazonScrapeResult[],
): ProductSignalEntry[] => {
  const byAsin = new Map(products.map((item) => [item.asin.toUpperCase(), item]));
  const entries: ProductSignalEntry[] = [];
  const seen = new Set<string>();

  for (const event of reviewEvents) {
    const asin = event.asin?.toUpperCase() ?? "";
    const product =
      (asin ? byAsin.get(asin) : undefined) ??
      ({
        asin: asin || event.title,
        title: event.title,
        price: "",
        url: "",
      } satisfies AmazonScrapeResult);

    const dedupeKey = product.asin.toUpperCase();
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const fusionParagraph = formatSentimentFusionParagraph(
      event.reddit ?? undefined,
      event.youtube ?? undefined,
    );

    if (!fusionParagraph.trim()) {
      continue;
    }

    entries.push({ product, fusionParagraph });
  }

  return entries;
};

export default function Home() {
  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [isExtractingKeywords, setIsExtractingKeywords] = useState(false);
  const [isScraping, setIsScraping] = useState(false);
  const [isConsulting, setIsConsulting] = useState(false);
  const [agentActivity, setAgentActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastScrapedItems, setLastScrapedItems] = useState<AmazonScrapeResult[] | null>(null);
  const [lastRecommendedItems, setLastRecommendedItems] = useState<AmazonScrapeResult[] | null>(
    null,
  );

  const scrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const lastScrapedItemsRef = useRef<AmazonScrapeResult[] | null>(null);
  const lastRecommendedItemsRef = useRef<AmazonScrapeResult[] | null>(null);

  const isBusy = isThinking || isExtractingKeywords || isScraping || isConsulting;

  useEffect(() => {
    lastScrapedItemsRef.current = lastScrapedItems;
  }, [lastScrapedItems]);

  useEffect(() => {
    lastRecommendedItemsRef.current = lastRecommendedItems;
  }, [lastRecommendedItems]);

  useEffect(() => {
    scrollAnchorRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, isThinking, isExtractingKeywords, isScraping, isConsulting, error]);

  const replaceAssistantMessage = (messageId: string, nextContent: string) => {
    setMessages((prev) =>
      prev.map((message) =>
        message.id === messageId ? { ...message, content: nextContent } : message,
      ),
    );
  };

  const applyActivityPhase = (phase: AgentActivityPhase) => {
    switch (phase) {
      case "keywords":
        setIsThinking(false);
        setIsExtractingKeywords(true);
        setIsScraping(false);
        setIsConsulting(false);
        break;
      case "scraping":
        setIsThinking(false);
        setIsExtractingKeywords(false);
        setIsScraping(true);
        setIsConsulting(false);
        break;
      case "reviews":
      case "consulting":
        setIsThinking(false);
        setIsExtractingKeywords(false);
        setIsScraping(false);
        setIsConsulting(true);
        break;
      case "thinking":
      default:
        setIsThinking(true);
        setIsExtractingKeywords(false);
        setIsScraping(false);
        setIsConsulting(false);
        break;
    }
  };

  const clearBusyFlags = () => {
    setIsThinking(false);
    setIsExtractingKeywords(false);
    setIsScraping(false);
    setIsConsulting(false);
    setAgentActivity(null);
  };

  /**
   * Runs one turn of the tool-calling agent and consumes its UI message stream.
   * Text deltas stream into the assistant bubble; custom `data-agent` parts drive
   * the loading flags, the product list, and the review signal sections.
   */
  const runAgentTurn = async (
    history: ChatMessage[],
    assistantMessageId: string,
  ): Promise<void> => {
    // Recommended picks first so follow-up "compare these" turns resolve them.
    const knownProducts = dedupeProductsByAsin([
      ...(lastRecommendedItemsRef.current ?? []),
      ...(lastScrapedItemsRef.current ?? []),
    ]).slice(0, 24);

    const response = await fetch("/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: history.map((message) => ({
          role: message.role,
          content: message.content,
        })),
        knownProducts,
      }),
    });

    if (!response.ok) {
      const payload = await safeParseJson(response);
      throw new Error(readErrorMessage(payload, "The agent API request failed."));
    }

    if (!response.body) {
      throw new Error("The agent API returned an empty stream.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";
    let streamedText = "";
    let hasStreamedText = false;
    let streamError: string | null = null;
    let searchedProducts: AmazonScrapeResult[] | null = null;
    const reviewEvents: AgentReviewEvent[] = [];

    const handleEvent = (event: AgentEvent) => {
      if (event.kind === "activity") {
        // Later tool steps re-arm the loading pills; the next text delta clears them.
        hasStreamedText = false;
        applyActivityPhase(event.phase);
        setAgentActivity(event.label);
        return;
      }

      if (event.kind === "products") {
        searchedProducts = event.products;
        lastScrapedItemsRef.current = event.products;
        setLastScrapedItems(event.products);
        return;
      }

      reviewEvents.push(event);
    };

    const handleChunk = (chunk: unknown) => {
      if (!chunk || typeof chunk !== "object") {
        return;
      }

      const type = (chunk as { type?: unknown }).type;

      if (type === "text-delta") {
        const delta = (chunk as { delta?: unknown }).delta;
        if (typeof delta === "string" && delta) {
          if (!hasStreamedText) {
            hasStreamedText = true;
            clearBusyFlags();
          }
          streamedText += delta;
          replaceAssistantMessage(assistantMessageId, streamedText);
        }
        return;
      }

      if (type === "data-agent") {
        const data = (chunk as { data?: unknown }).data;
        if (isAgentEvent(data)) {
          handleEvent(data);
        }
        return;
      }

      if (type === "tool-input-available") {
        const toolName = (chunk as { toolName?: unknown }).toolName;
        if (typeof toolName === "string") {
          setAgentActivity(TOOL_ACTIVITY_LABELS[toolName] ?? `Running ${toolName}`);
          applyActivityPhase(toolName === "get_review_signals" ? "reviews" : "scraping");
        }
        return;
      }

      if (type === "error") {
        const errorText = (chunk as { errorText?: unknown }).errorText;
        if (typeof errorText === "string" && errorText) {
          streamError = errorText;
        }
      }
    };

    const flushBuffer = (final: boolean) => {
      while (true) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary === -1) {
          break;
        }

        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) {
            continue;
          }

          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") {
            continue;
          }

          try {
            handleChunk(JSON.parse(payload));
          } catch {
            // Ignore malformed frames rather than killing the whole stream.
          }
        }
      }

      if (final && buffer.trim().startsWith("data:")) {
        const payload = buffer.trim().slice(5).trim();
        if (payload && payload !== "[DONE]") {
          try {
            handleChunk(JSON.parse(payload));
          } catch {
            // Ignore trailing partial frame.
          }
        }
        buffer = "";
      }
    };

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      flushBuffer(false);
    }

    buffer += decoder.decode();
    flushBuffer(true);

    if (streamError && !streamedText.trim()) {
      throw new Error(streamError);
    }

    const finalText = streamedText.trim();

    if (!finalText) {
      throw new Error("The agent returned an empty response.");
    }

    const productPool = searchedProducts ?? lastScrapedItemsRef.current ?? [];

    if (productPool.length > 0) {
      const recommended = selectRecommendedProducts(finalText, productPool);
      if (recommended.length > 0) {
        setLastRecommendedItems(recommended);
      }
    }

    const signalSections = buildProductSignalEntries(reviewEvents, productPool);
    const withCommunity =
      signalSections.length > 0
        ? appendProductSignalSections(finalText, signalSections)
        : finalText;

    replaceAssistantMessage(assistantMessageId, withCommunity);
  };

  const submitMessage = async (userMessage: string) => {
    if (!userMessage || isBusy) {
      return;
    }

    setError(null);
    const userTurn: ChatMessage = {
      id: makeId(),
      role: "user",
      content: userMessage,
    };
    const historyWithUser = [...messages, userTurn];
    const assistantMessageId = makeId();

    setMessages([
      ...historyWithUser,
      { id: assistantMessageId, role: "assistant", content: "" },
    ]);
    setQuery("");
    setAgentActivity(null);
    setIsThinking(true);

    try {
      await runAgentTurn(historyWithUser, assistantMessageId);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to process chat turn.";
      replaceAssistantMessage(
        assistantMessageId,
        `**Research couldn’t finish.** ${message} Check the connection and try again.`,
      );
      setError(message);
    } finally {
      clearBusyFlags();
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitMessage(query.trim());
  };

  const handleQueryKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      isBusy
    ) {
      return;
    }
    event.preventDefault();
    if (query.trim()) event.currentTarget.form?.requestSubmit();
  };

  const handleNewChat = () => {
    if (isBusy) return;
    setMessages([]);
    setQuery("");
    setError(null);
    setLastScrapedItems(null);
    setLastRecommendedItems(null);
    lastScrapedItemsRef.current = null;
    lastRecommendedItemsRef.current = null;
    setIsSidebarOpen(false);
  };

  return (
    <div className="app-shell">
      {isSidebarOpen && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}

      <aside className={`sidebar${isSidebarOpen ? " open" : ""}`} aria-label="Consultation navigation">
        <div className="sidebar-inner">
          <div className="brand-row">
            <div className="brand-lockup">
              <div className="brand-mark"><AppIcon name="spark" size={16} /></div>
              <div>
                <div className="brand-name">Northstar</div>
                <div className="brand-note">Buying intelligence</div>
              </div>
            </div>
            <button
              type="button"
              className="icon-button close-sidebar"
              aria-label="Close navigation"
              onClick={() => setIsSidebarOpen(false)}
            >
              <AppIcon name="close" />
            </button>
          </div>

          <button
            type="button"
            className="new-chat-button"
            onClick={handleNewChat}
            disabled={isBusy}
          >
            <span className="new-chat-main"><AppIcon name="new" /> New consultation</span>
          </button>

          {messages.length > 0 && (
            <section className="sidebar-section" aria-labelledby="active-chat-label">
              <p id="active-chat-label" className="section-label">Open now</p>
              <div className="conversation-item">
                <AppIcon name="message" size={14} />
                <span>{messages.find((message) => message.role === "user")?.content}</span>
              </div>
            </section>
          )}

          <section className="sidebar-section" aria-labelledby="method-label">
            <p id="method-label" className="section-label">How your answer is built</p>
            <ol className="method-list">
              <li className="method-item">
                <span className="method-dot" />
                <div><div className="method-title">Understand</div><p className="method-copy">Turn your needs into a clear buying brief.</p></div>
              </li>
              <li className="method-item">
                <span className="method-dot" />
                <div><div className="method-title">Scout</div><p className="method-copy">Search live listings that fit your limits.</p></div>
              </li>
              <li className="method-item">
                <span className="method-dot" />
                <div><div className="method-title">Verify</div><p className="method-copy">Cross-check reviewer and owner signals.</p></div>
              </li>
            </ol>
          </section>

          <div className="sidebar-spacer" />

          <div className="source-panel">
            <div className="source-heading"><AppIcon name="shield" size={14} /> Evidence, not ads</div>
            <div className="source-grid" aria-label="Research sources">
              <span className="source-chip">Amazon.ca</span>
              <span className="source-chip">Reddit</span>
              <span className="source-chip">YouTube</span>
            </div>
          </div>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-button mobile-menu"
              aria-label="Open navigation"
              onClick={() => setIsSidebarOpen(true)}
            >
              <AppIcon name="menu" />
            </button>
            <h1 className="page-title">Buying desk <span className="page-context">Independent product research</span></h1>
          </div>
          <div className="topbar-status" aria-label="Research tools ready">
            <span className="status-dot" />
            <span>Research tools ready</span>
          </div>
        </header>

        <section className="chat-scroll" aria-label="Conversation" aria-live="polite">
          {messages.length === 0 ? (
            <div className="empty-state">
              <div className="empty-content">
                <div className="hero-kicker">Your independent buying guide</div>
                <h2 className="hero-title">What are we <em>shopping for?</em></h2>
                <p className="hero-copy">
                  Tell me what you need, what matters, and where you refuse to compromise.
                  I’ll turn it into a shortlist backed by real listings and real-world reviews.
                </p>
                <div className="prompt-grid">
                  {STARTER_PROMPTS.map((starter) => (
                    <button
                      key={starter.category}
                      type="button"
                      className="prompt-card"
                      disabled={isBusy}
                      onClick={() => void submitMessage(starter.prompt)}
                    >
                      <span>
                        <span className="prompt-category">{starter.category}</span>
                        <span className="prompt-text">{starter.prompt}</span>
                      </span>
                      <span className="prompt-arrow"><AppIcon name="arrow" size={13} /></span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="message-list">
              {messages.map((message, index) =>
                message.role === "user" ? (
                  <article key={message.id} className="message-row user">
                    <div className="user-bubble whitespace-pre-wrap">{message.content}</div>
                  </article>
                ) : (
                  <article key={message.id} className="message-row assistant">
                    <div className="assistant-mark"><AppIcon name="spark" size={14} /></div>
                    <div className="message-body">
                      <div className="message-meta">
                        <span className="ai-label">Northstar</span>
                        {lastScrapedItems && index === messages.length - 1 && message.content && (
                          <span className="verified-label"><AppIcon name="check" size={11} /> Research checked</span>
                        )}
                      </div>
                      {message.content ? (
                        <div className="assistant-response">
                          <ReactMarkdown
                            components={{
                              a: ({ href, children }) => (
                                <a href={href} target="_blank" rel="noopener noreferrer">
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
                        </div>
                      ) : (
                        <div className="thinking-card" role="status">
                          <div className="thinking-rail"><span className="thinking-pulse" /></div>
                          <div>
                            <p className="thinking-title">Building your answer</p>
                            <p className="thinking-copy">
                              {agentActivity ?? "Reading the brief and planning the next step…"}
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  </article>
                ),
              )}

              {lastScrapedItems && !isScraping && (
                <div className="result-note">
                  <AppIcon name="check" size={11} />
                  {lastScrapedItems.length} matching product{lastScrapedItems.length === 1 ? "" : "s"} reviewed
                </div>
              )}

              <div ref={scrollAnchorRef} />
            </div>
          )}
        </section>

        <div className="composer-dock">
          <form onSubmit={handleSubmit} className="composer-form">
            <label htmlFor="tech-query" className="sr-only">Ask Northstar what to buy</label>
            <div className="composer">
              <div className="composer-main">
                <textarea
                  id="tech-query"
                  name="query"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={handleQueryKeyDown}
                  placeholder="Describe what you need and what matters most…"
                  rows={2}
                  disabled={isBusy}
                />
                <button
                  type="submit"
                  className={`send-button${isBusy ? " is-busy" : ""}`}
                  disabled={isBusy || query.trim().length === 0}
                  aria-label={isBusy ? "Research in progress" : "Send message"}
                >
                  <AppIcon name={isBusy ? "spinner" : "arrow"} size={17} />
                </button>
              </div>
              <div className="composer-foot">
                <div className="composer-sources" aria-label="Available research sources">
                  <span className="composer-source">Amazon</span>
                  <span className="composer-source">Reddit</span>
                  <span className="composer-source">YouTube</span>
                </div>
                <span className="composer-hint">Enter to send · Shift + Enter for a new line</span>
              </div>
            </div>
          </form>
        </div>
      </main>
    </div>
  );
}
