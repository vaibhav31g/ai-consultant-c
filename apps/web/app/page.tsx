"use client";

import {
  FormEvent,
  KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";

type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
};

type ScrapeApiResponse = {
  data: AmazonScrapeResult[];
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
};

type SystemState = {
  budget: string | null;
  screen: string | null;
  ram: string | null;
  size: string | null;
  storage: string | null;
  productType: string | null;
  useCase: string | null;
  brand: string | null;
  gpu: string | null;
  cpu: string | null;
  os: string | null;
  extras: string[];
  preferenceProbePending: boolean;
};

type AssistantTurnApiResponse = {
  intent: "INTENT_SEARCH" | "INTENT_INTERVIEW" | "INTENT_ANALYZE";
  shouldStartSearch: boolean;
  assistantMessage: string;
  updatedSystemState: SystemState;
  queryForKeywords: string | null;
};

type RedditSentimentResponse = {
  top_complaints: string[];
  community_verdict: string;
  sentiment_score: number;
  has_signal: boolean;
  matched_posts: number;
  summary_paragraph?: string | null;
  matched_model?: string | null;
  matched_subreddits?: string[];
  top_post_url?: string | null;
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

const DEFAULT_SYSTEM_STATE: SystemState = {
  budget: null,
  screen: null,
  ram: null,
  size: null,
  storage: null,
  productType: null,
  useCase: null,
  brand: null,
  gpu: null,
  cpu: null,
  os: null,
  extras: [],
  preferenceProbePending: false,
};

const makeId = () => `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const SCRAPER_API_BASE_URL =
  process.env.NEXT_PUBLIC_SCRAPER_API_BASE_URL ?? "http://localhost:8000";
const AMAZON_SCRAPE_PAGE_SIZE = 48;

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

const isScrapeApiResponse = (value: unknown): value is ScrapeApiResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ScrapeApiResponse>;

  return Array.isArray(candidate.data) && candidate.data.every(isAmazonScrapeResult);
};

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isSystemState = (value: unknown): value is SystemState => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<SystemState>;

  return (
    isNullableString(candidate.budget) &&
    isNullableString(candidate.screen) &&
    isNullableString(candidate.ram) &&
    isNullableString(candidate.size) &&
    isNullableString(candidate.storage) &&
    isNullableString(candidate.productType) &&
    isNullableString(candidate.useCase) &&
    isNullableString(candidate.brand) &&
    isNullableString(candidate.gpu) &&
    isNullableString(candidate.cpu) &&
    isNullableString(candidate.os) &&
    Array.isArray(candidate.extras) &&
    candidate.extras.every((item) => typeof item === "string") &&
    typeof candidate.preferenceProbePending === "boolean"
  );
};

const isAssistantTurnApiResponse = (
  value: unknown,
): value is AssistantTurnApiResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AssistantTurnApiResponse>;

  return (
    (candidate.intent === "INTENT_SEARCH" ||
      candidate.intent === "INTENT_INTERVIEW" ||
      candidate.intent === "INTENT_ANALYZE") &&
    typeof candidate.shouldStartSearch === "boolean" &&
    typeof candidate.assistantMessage === "string" &&
    isSystemState(candidate.updatedSystemState) &&
    (candidate.queryForKeywords === null ||
      typeof candidate.queryForKeywords === "string")
  );
};

const isRedditSentimentResponse = (
  value: unknown,
): value is RedditSentimentResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<RedditSentimentResponse>;

  return (
    Array.isArray(candidate.top_complaints) &&
    candidate.top_complaints.every((item) => typeof item === "string") &&
    typeof candidate.community_verdict === "string" &&
    typeof candidate.sentiment_score === "number" &&
    Number.isFinite(candidate.sentiment_score) &&
    typeof candidate.has_signal === "boolean" &&
    typeof candidate.matched_posts === "number" &&
    Number.isFinite(candidate.matched_posts) &&
    (candidate.summary_paragraph === undefined ||
      candidate.summary_paragraph === null ||
      typeof candidate.summary_paragraph === "string") &&
    (candidate.matched_model === undefined ||
      candidate.matched_model === null ||
      typeof candidate.matched_model === "string") &&
    (candidate.top_post_url === undefined ||
      candidate.top_post_url === null ||
      typeof candidate.top_post_url === "string") &&
    (candidate.matched_subreddits === undefined ||
      (Array.isArray(candidate.matched_subreddits) &&
        candidate.matched_subreddits.every((item) => typeof item === "string")))
  );
};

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

const safeParseJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const readErrorMessage = (payload: unknown, fallback: string): string => {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    typeof (payload as { error: unknown }).error === "string"
  ) {
    return (payload as { error: string }).error;
  }
  if (
    payload &&
    typeof payload === "object" &&
    "detail" in payload &&
    typeof (payload as { detail: unknown }).detail === "string"
  ) {
    return (payload as { detail: string }).detail;
  }

  return fallback;
};

const toApiMessageHistory = (history: ChatMessage[]) =>
  history.slice(-8).map((message) => ({
    role: message.role,
    content: message.content,
  }));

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

const PRODUCT_REFERENCE_STOP_WORDS = new Set([
  "gaming",
  "laptop",
  "notebook",
  "geforce",
  "nvidia",
  "intel",
  "amd",
  "core",
  "ultra",
  "ryzen",
  "rtx",
  "ram",
  "ssd",
  "tb",
  "gb",
  "fhd",
  "qhd",
  "wqxga",
  "oled",
  "ips",
  "screen",
  "display",
  "windows",
  "inch",
  "with",
  "for",
]);

const tokenizeReferenceText = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

const extractProductReferenceTokens = (product: AmazonScrapeResult): string[] => {
  const rawTokens = tokenizeReferenceText(product.title);
  const brandToken = rawTokens[0] ?? "";
  const filtered = rawTokens.filter((token) => {
    if (/^\d+$/.test(token)) {
      return false;
    }
    if (PRODUCT_REFERENCE_STOP_WORDS.has(token)) {
      return false;
    }
    if (token.length < 3 && token !== brandToken) {
      return false;
    }
    return true;
  });

  return Array.from(new Set(filtered)).slice(0, 8);
};

const resolveMentionedProducts = (
  userQuery: string,
  products: AmazonScrapeResult[],
): AmazonScrapeResult[] => {
  if (products.length <= 1) {
    return products.slice(0, 1);
  }

  const normalizedQuery = userQuery.toLowerCase();
  const ordinalPatterns = [
    { index: 0, pattern: /\b(?:first|1st)\b/ },
    { index: 1, pattern: /\b(?:second|2nd)\b/ },
    { index: 2, pattern: /\b(?:third|3rd)\b/ },
  ];
  const ordinalMatches = ordinalPatterns
    .filter(({ pattern, index }) => pattern.test(normalizedQuery) && products[index])
    .map(({ index }) => products[index]);

  if (ordinalMatches.length > 0) {
    return ordinalMatches;
  }

  const queryTokens = tokenizeReferenceText(userQuery).filter(
    (token) =>
      !PRODUCT_REFERENCE_STOP_WORDS.has(token) &&
      !/^\d+$/.test(token) &&
      token.length >= 2,
  );

  if (queryTokens.length === 0) {
    return products.slice(0, 3);
  }

  const scored = products
    .map((product) => {
      const referenceTokens = extractProductReferenceTokens(product);
      const tokenSet = new Set(referenceTokens);
      const matchedTokens = queryTokens.filter((token) => tokenSet.has(token)).length;
      const alias = referenceTokens.slice(0, 2).join(" ");
      const aliasBonus = alias && normalizedQuery.includes(alias) ? 2 : 0;

      return {
        product,
        score: matchedTokens + aliasBonus,
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);

  if (scored.length === 0) {
    return products.slice(0, 3);
  }

  if (scored.length === 1) {
    return [scored[0].product];
  }

  if (scored[0].score > scored[1].score) {
    return [scored[0].product];
  }

  const asksForComparison = /\b(compare|vs\.?|versus|and|between)\b/.test(normalizedQuery);
  if (asksForComparison) {
    return scored.map((entry) => entry.product).slice(0, 3);
  }

  return products.slice(0, 3);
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

export default function Home() {
  const [query, setQuery] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [systemState, setSystemState] = useState<SystemState>(DEFAULT_SYSTEM_STATE);
  const [isThinking, setIsThinking] = useState(false);
  const [isExtractingKeywords, setIsExtractingKeywords] = useState(false);
  const [isScraping, setIsScraping] = useState(false);
  const [isConsulting, setIsConsulting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastScrapedItems, setLastScrapedItems] = useState<AmazonScrapeResult[] | null>(null);
  const [lastRecommendedItems, setLastRecommendedItems] = useState<AmazonScrapeResult[] | null>(
    null,
  );

  const pendingQueryRef = useRef<string | null>(null);
  const scrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const activeAssistantMessageIdRef = useRef<string | null>(null);
  const systemStateRef = useRef<SystemState>(DEFAULT_SYSTEM_STATE);

  const isBusy = isThinking || isExtractingKeywords || isScraping || isConsulting;

  useEffect(() => {
    systemStateRef.current = systemState;
  }, [systemState]);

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

  const requestConsultantResponse = async (
    userQuery: string,
    scrapedData: AmazonScrapeResult[],
    assistantMessageId: string,
    messageHistory: ChatMessage[],
  ): Promise<string> => {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: userQuery,
        scrapedData,
        messages: messageHistory.map((m) => ({ role: m.role, content: m.content })),
        systemState: systemStateRef.current,
      }),
    });

    if (!response.ok) {
      const fallback = "The consultant API request failed.";
      const text = await response.text();
      throw new Error(text || fallback);
    }

    if (!response.body) {
      const fullText = await response.text();
      const normalized = fullText.trim();
      replaceAssistantMessage(assistantMessageId, normalized);
      return normalized;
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
    const normalized = streamedText.trim() || "No recommendation returned.";
    replaceAssistantMessage(assistantMessageId, normalized);
    return normalized;
  };

  const requestAssistantTurn = async (
    userMessage: string,
    messageHistory: ChatMessage[],
    candidateProducts: AmazonScrapeResult[],
  ): Promise<AssistantTurnApiResponse> => {
    const response = await fetch("/api/assistant-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userMessage,
        recentMessages: toApiMessageHistory(messageHistory),
        systemState: systemStateRef.current,
        candidateProducts,
      }),
    });

    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(readErrorMessage(payload, "Failed to process assistant turn."));
    }

    if (!isAssistantTurnApiResponse(payload)) {
      throw new Error("Assistant turn API returned an invalid response.");
    }

    return payload;
  };

  const extractSearchKeywords = async (
    seedQuery: string,
    messageHistory: ChatMessage[],
    nextSystemState: SystemState,
  ): Promise<string> => {
    const response = await fetch("/api/keywords", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userMessage: seedQuery,
        recentMessages: toApiMessageHistory(messageHistory),
        systemState: nextSystemState,
      }),
    });

    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(
        readErrorMessage(payload, "Failed to extract search keywords."),
      );
    }

    const keywords =
      payload &&
      typeof payload === "object" &&
      "keywords" in payload &&
      typeof (payload as { keywords: unknown }).keywords === "string"
        ? (payload as { keywords: string }).keywords
        : seedQuery;

    const trimmed = keywords.trim();

    if (!trimmed) {
      throw new Error("Keyword extractor returned an empty query.");
    }

    return trimmed;
  };

  const requestAnalyzeResponse = async (
    userQuery: string,
    products: AmazonScrapeResult[],
    messageHistory: ChatMessage[],
  ): Promise<string> => {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: userQuery,
        products,
        messages: toApiMessageHistory(messageHistory),
        systemState: systemStateRef.current,
      }),
    });

    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(readErrorMessage(payload, "Failed to analyze compared products."));
    }

    const analysis =
      payload &&
      typeof payload === "object" &&
      "analysis" in payload &&
      typeof (payload as { analysis: unknown }).analysis === "string"
        ? (payload as { analysis: string }).analysis.trim()
        : "";

    if (!analysis) {
      throw new Error("Analyze API returned an empty response.");
    }

    return analysis;
  };

  const requestAmazonScrape = async (
    keywords: string,
    limit = AMAZON_SCRAPE_PAGE_SIZE,
  ): Promise<AmazonScrapeResult[]> => {
    const base = SCRAPER_API_BASE_URL.replace(/\/+$/, "");
    const params = new URLSearchParams({
      keywords,
      limit: String(limit),
    });
    const response = await fetch(`${base}/scrape?${params.toString()}`);
    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(readErrorMessage(payload, "Scraper API request failed."));
    }

    if (!isScrapeApiResponse(payload)) {
      throw new Error("Scraper API returned an invalid response.");
    }

    return payload.data;
  };

  const requestRedditSentiment = async (
    modelName: string,
  ): Promise<RedditSentimentResponse> => {
    const sanitized = sanitizeTitleForReddit(modelName);
    const base = SCRAPER_API_BASE_URL.replace(/\/+$/, "");
    const params = new URLSearchParams({ model_name: sanitized });

    const response = await fetch(
      `${base}/api/verify-sentiment?${params.toString()}`,
    );
    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(
        readErrorMessage(payload, "Failed to verify Reddit sentiment."),
      );
    }

    if (!isRedditSentimentResponse(payload)) {
      throw new Error("Reddit sentiment API returned an invalid response.");
    }

    return payload;
  };

  const requestYouTubeReview = async (
    modelName: string,
  ): Promise<YouTubeReviewResponse> => {
    const sanitized = sanitizeTitleForReddit(modelName);
    const params = new URLSearchParams({ model_name: sanitized });

    const response = await fetch(`/api/youtube-review?${params.toString()}`);
    const payload = await safeParseJson(response);

    if (!response.ok) {
      throw new Error(
        readErrorMessage(payload, "Failed to verify YouTube review signal."),
      );
    }

    if (!isYouTubeReviewResponse(payload)) {
      throw new Error("YouTube review API returned an invalid response.");
    }

    return payload;
  };

  const handleScrapeSuccess = async (scrapedData: AmazonScrapeResult[]) => {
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

      const recommendationText = await requestConsultantResponse(
        currentQuery,
        scrapedData,
        assistantMessageId,
        messagesAtScrapeTime,
      );

      const recommendedProducts = selectRecommendedProducts(
        recommendationText,
        scrapedData,
      );
      if (recommendedProducts.length > 0) {
        setLastRecommendedItems(recommendedProducts);
      }

      const topWinners = (recommendedProducts.length > 0
        ? recommendedProducts
        : scrapedData.slice(0, 3)
      ).slice(0, 3);

      if (topWinners.length > 0) {
        const verificationResults = await Promise.allSettled(
          topWinners.map(async (product, index) => {
            if (index > 0) {
              await new Promise((r) => setTimeout(r, index * 1500));
            }

            const [redditResult, youtubeResult] = await Promise.allSettled([
              requestRedditSentiment(product.title),
              requestYouTubeReview(product.title),
            ]);

            return {
              product,
              redditResult,
              youtubeResult,
            };
          }),
        );

        for (const result of verificationResults) {
          if (result.status === "rejected") {
            console.warn("[Signal verification] request failed:", result.reason);
          }
        }

        const signalSections = verificationResults
          .filter(
            (
              result,
            ): result is PromiseFulfilledResult<{
              product: AmazonScrapeResult;
              redditResult: PromiseSettledResult<RedditSentimentResponse>;
              youtubeResult: PromiseSettledResult<YouTubeReviewResponse>;
            }> => result.status === "fulfilled",
          )
          .map((result) => {
            const { product, redditResult, youtubeResult } = result.value;

            if (redditResult.status === "rejected") {
              console.warn(
                "[Reddit sentiment] request failed:",
                redditResult.reason,
              );
            }
            if (youtubeResult.status === "rejected") {
              console.warn(
                "[YouTube review] request failed:",
                youtubeResult.reason,
              );
            }

            const debugParagraphs: string[] = [];
            if (
              process.env.NODE_ENV !== "production" &&
              youtubeResult.status === "rejected"
            ) {
              const reason =
                youtubeResult.reason instanceof Error
                  ? youtubeResult.reason.message
                  : String(youtubeResult.reason);
              debugParagraphs.push(`YouTube review request failed: ${reason}`);
            }

            return {
              product,
              fusionParagraph: formatSentimentFusionParagraph(
                redditResult.status === "fulfilled" ? redditResult.value : undefined,
                youtubeResult.status === "fulfilled" ? youtubeResult.value : undefined,
              ),
              debugParagraphs,
            };
          })
          .filter(
            (entry) => Boolean(entry.fusionParagraph?.trim()),
          );

        if (signalSections.length > 0) {
          const withCommunity = appendProductSignalSections(
            recommendationText,
            signalSections,
          );
          replaceAssistantMessage(assistantMessageId, withCommunity);
        }
      }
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
  };

  const handleScrapeError = (extensionError: string) => {
    pendingQueryRef.current = null;
    activeAssistantMessageIdRef.current = null;
    setIsScraping(false);
    setIsConsulting(false);
    setError(extensionError);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const userMessage = query.trim();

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
    setMessages(historyWithUser);
    setQuery("");
    setIsThinking(true);

    try {
      const candidateProductsForAnalyze = (
        lastRecommendedItems && lastRecommendedItems.length > 0
          ? lastRecommendedItems
          : lastScrapedItems ?? []
      ).slice(0, 3);

      const turn = await requestAssistantTurn(
        userMessage,
        historyWithUser,
        candidateProductsForAnalyze,
      );
      setSystemState(turn.updatedSystemState);
      systemStateRef.current = turn.updatedSystemState;

      if (turn.intent === "INTENT_ANALYZE") {
        if (candidateProductsForAnalyze.length === 0) {
          const fallbackMessage =
            turn.assistantMessage.trim() ||
            "I need products on the table before I can compare them. Give me the product type and your budget so I can pull options.";
          setMessages((prev) => [
            ...prev,
            {
              id: makeId(),
              role: "assistant",
              content: fallbackMessage,
            },
          ]);
          pendingQueryRef.current = null;
          return;
        }

        const resolvedProductsForAnalyze = resolveMentionedProducts(
          userMessage,
          candidateProductsForAnalyze,
        );

        const assistantMessageId = makeId();
        setMessages((prev) => [
          ...prev,
          {
            id: assistantMessageId,
            role: "assistant",
            content: "",
          },
        ]);

        const analysis = await requestAnalyzeResponse(
          userMessage,
          resolvedProductsForAnalyze,
          historyWithUser,
        );
        replaceAssistantMessage(assistantMessageId, analysis);
        pendingQueryRef.current = null;
        return;
      }

      let historyAfterAssistant = historyWithUser;
      const assistantReply = turn.assistantMessage.trim();

      if (assistantReply) {
        const assistantTurn: ChatMessage = {
          id: makeId(),
          role: "assistant",
          content: assistantReply,
        };
        historyAfterAssistant = [...historyWithUser, assistantTurn];
        setMessages(historyAfterAssistant);
      }

      if (turn.intent !== "INTENT_SEARCH" || !turn.shouldStartSearch) {
        pendingQueryRef.current = null;
        return;
      }

      const querySeed = (turn.queryForKeywords || userMessage).trim();
      pendingQueryRef.current = querySeed;

      setIsThinking(false);
      setIsExtractingKeywords(true);
      const searchKeywords = await extractSearchKeywords(
        querySeed,
        historyAfterAssistant,
        turn.updatedSystemState,
      );
      setIsExtractingKeywords(false);
      setIsScraping(true);
      const scrapedData = await requestAmazonScrape(searchKeywords);
      await handleScrapeSuccess(scrapedData);
    } catch (err) {
      setIsScraping(false);
      setIsConsulting(false);
      setIsExtractingKeywords(false);
      setIsThinking(false);
      const msg =
        err instanceof Error ? err.message : "Failed to process chat turn.";
      handleScrapeError(msg);
      pendingQueryRef.current = null;
    } finally {
      setIsThinking(false);
    }
  };

  const handleQueryKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter") {
      return;
    }
    if (event.shiftKey) {
      return;
    }
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (isBusy) {
      return;
    }
    if (!query.endsWith("\n")) {
      return;
    }
    event.preventDefault();
    if (query.trim().length === 0) {
      return;
    }
    event.currentTarget.form?.requestSubmit();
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
                Chat naturally to refine what you want. I only trigger Amazon scouting when your intent is clearly search-ready.
              </p>
            </div>
            <div className="hidden rounded-2xl border border-white/10 bg-white/5 px-3 py-2 text-right text-xs text-slate-300 sm:block">
              <div className="font-medium text-slate-100">Scraper backend</div>
              <div>FastAPI + Scrapling</div>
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
                        Thinking...
                      </span>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}

          {(isThinking ||
            isExtractingKeywords ||
            isScraping ||
            isConsulting ||
            error ||
            lastScrapedItems) && (
            <div className="mt-5 space-y-3">
              {isThinking && !isExtractingKeywords && !isScraping && !isConsulting && (
                <div className="inline-flex items-center gap-3 rounded-full border border-cyan-300/20 bg-cyan-300/10 px-4 py-2 text-sm text-cyan-50">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-300" />
                  Thinking...
                </div>
              )}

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
                  Received {lastScrapedItems.length} scraped item{lastScrapedItems.length === 1 ? "" : "s"} from scraper API.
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
                onKeyDown={handleQueryKeyDown}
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
                {isBusy ? "Working..." : "Send"}
              </button>
            </div>
            <p className="text-xs text-slate-500">
              Press Enter twice to send (or use Send). Shift+Enter adds a line without sending. This app fetches
              scraped Amazon JSON from your Python scraper API. No scraping runs in Next.js.
            </p>
          </form>
        </footer>
      </main>
    </div>
  );
}
