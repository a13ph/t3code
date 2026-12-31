import {
  draftCitationSources,
  QUICK_ANSWER_LABELS,
  quickAnswerEdit,
} from "@t3tools/client-runtime/quick-answers";
import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  collectCitedAssistantSpans,
  QUICK_ANSWERS,
  serializeAssistantCitation,
  withAssistantCitationComment,
  withDraftAnswer,
  type CitedAssistantSpan,
  type QuickAnswer,
} from "@t3tools/shared/assistantCitations";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Pressable, useWindowDimensions, View, type ViewInstance } from "react-native";
import type { RenderedTextChangeEvent, TextPressEvent } from "react-native-enriched-markdown";
import { AssistantCitationSheet } from "../../components/AssistantCitationSheet";
import { AppText as Text } from "../../components/ui/AppText";
import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { assistantCitationDraftWithinLimit } from "../../lib/composerContext";
import {
  citedSpanHighlights,
  findTappedCodeBlock,
  findTappedQuickAnswerItem,
} from "../../lib/quickAnswerItems";
import { citationsOfView } from "../../lib/assistantCitationSelection";
import { useStableCallback } from "../../lib/useStableCallback";
import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";
import {
  getComposerDraftSnapshot,
  insertComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useTimelineVisibleTurnItems } from "../../state/use-thread-detail";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const { actions: ACTIONS } = DEFAULT_HIGHLIGHTER_SETTINGS;
const PAD_SIZE = 168;
const BUTTON_SIZE = 56;
const PAD_MARGIN = 8;

/** The web's success, destructive, warning and info. */
const ANSWER_RGB: Record<QuickAnswer, string> = {
  yes: "16, 185, 129",
  no: "251, 65, 74",
  explain: "245, 158, 11",
  later: "59, 130, 246",
};
const ANSWER_TINT: Record<QuickAnswer, string> = {
  yes: `rgba(${ANSWER_RGB.yes}, 0.24)`,
  no: `rgba(${ANSWER_RGB.no}, 0.24)`,
  explain: `rgba(${ANSWER_RGB.explain}, 0.24)`,
  later: `rgba(${ANSWER_RGB.later}, 0.24)`,
};
const MIDDLE = (PAD_SIZE - BUTTON_SIZE) / 2;
const BUTTON_PLACES: Record<QuickAnswer, { left: number; top: number }> = {
  yes: { left: MIDDLE, top: 0 },
  no: { left: MIDDLE, top: PAD_SIZE - BUTTON_SIZE },
  explain: { left: 0, top: MIDDLE },
  later: { left: PAD_SIZE - BUTTON_SIZE, top: MIDDLE },
};

type Cite = (citation: AssistantCitation, options?: { readonly focus?: boolean }) => void;

const QuickAnswerContext = createContext<{
  readonly spans: ReadonlyMap<string, ReadonlyArray<CitedAssistantSpan>>;
  readonly draftKey: string | null;
  /** Absent while the composer takes no citation. */
  readonly onCite: Cite | undefined;
} | null>(null);

/** Collects the passages a thread and its draft cite, for the replies below it. */
export function QuickAnswerProvider(props: {
  readonly detailRef: ScopedThreadRef | null;
  readonly draftKey: string | null;
  readonly onCite: Cite | undefined;
  readonly children: ReactNode;
}) {
  const { draftKey, onCite } = props;
  const turnItems = useTimelineVisibleTurnItems(props.detailRef);
  // Strings, so typing and streamed output leave the replies below alone.
  const draft = draftCitationSources(useComposerDraft(draftKey).text);
  const sent = useMemo(
    () =>
      turnItems
        .flatMap(({ item }) =>
          item.type === "user_message" ? [draftCitationSources(item.text)] : [],
        )
        .filter((sources) => sources !== "")
        .join(" "),
    [turnItems],
  );
  const spans = useMemo(() => collectCitedAssistantSpans([sent, draft]), [sent, draft]);
  const value = useMemo(() => ({ spans, draftKey, onCite }), [spans, draftKey, onCite]);
  return <QuickAnswerContext value={value}>{props.children}</QuickAnswerContext>;
}

/** The reply that the markdown views below it show parts of. */
export const QuickAnswerSourceContext = createContext<
  | (Pick<AssistantCitation, "environmentId" | "threadId" | "messageId"> & {
      readonly markdown: string;
    })
  | null
>(null);

/** Adds the tap on an item or block, and the colors of cited passages, to one markdown view. */
export function QuickAnswerText(props: {
  readonly path: string;
  readonly textProps: SelectableMarkdownTextProps;
  readonly children: (textProps: SelectableMarkdownTextProps) => ReactNode;
}) {
  const { path, textProps } = props;
  const m = useMessages();
  const answers = useContext(QuickAnswerContext);
  const source = useContext(QuickAnswerSourceContext);
  const { themeVariables } = useAppearancePreferences();
  const [shown, setShown] = useState<RenderedTextChangeEvent | null>(null);
  const [pad, setPad] = useState<Pick<PadProps, "label" | "citation"> | null>(null);
  const [commenting, setCommenting] = useState<AssistantCitation | null>(null);
  const touchRef = useRef({ x: 0, y: 0 });
  const spans = source ? answers?.spans.get(source.messageId) : undefined;
  const replyMarkdown = source?.markdown;
  const highlights = useMemo(() => {
    if (!shown || !spans || replyMarkdown === undefined) return undefined;
    // The theme's hex can carry an alpha of its own.
    const muted = themeVariables["--color-foreground-muted"].slice(0, 7);
    return citedSpanHighlights(shown, citationsOfView(replyMarkdown, path, spans, m), {
      ...ANSWER_TINT,
      // 40%, as on the web, and 20% where the tint covers the text.
      plain: `${muted}66`,
      plainBlock: `${muted}33`,
    });
  }, [shown, spans, replyMarkdown, path, m, themeVariables]);
  const openPad = (found: ReturnType<typeof findTappedCodeBlock>) => {
    if (!found || !source) return;
    void Haptics.selectionAsync();
    const { environmentId, threadId, messageId } = source;
    setPad({
      label: found.label,
      citation: { version: 1, environmentId, threadId, messageId, ...found.selector },
    });
  };
  // Stable, so a streamed reply keeps the code blocks it has drawn.
  const onCodePress = useStableCallback((code: string) => {
    if (!source) return;
    openPad(
      findTappedCodeBlock({
        markdown: source.markdown,
        segment: textProps.markdown,
        path,
        code,
        m,
      }),
    );
  });
  if (!answers || !source) return props.children(textProps);

  const { draftKey, onCite } = answers;
  const onTextPress = (tap: TextPressEvent) =>
    openPad(
      findTappedQuickAnswerItem({
        markdown: source.markdown,
        segment: textProps.markdown,
        path,
        tap,
        m,
      }),
    );
  const answer = (citation: AssistantCitation, picked: QuickAnswer) => {
    if (draftKey === null) return;
    const { text } = getComposerDraftSnapshot(draftKey);
    const edit = quickAnswerEdit(text, citation, picked);
    if (edit) {
      insertComposerDraftText(draftKey, edit.text, { text, start: edit.start, end: edit.end });
    } else {
      onCite?.(withDraftAnswer(citation, ACTIONS[picked].comment, ACTIONS), { focus: false });
    }
  };

  return (
    <View
      style={{ flexShrink: 1, minWidth: 0 }}
      onTouchStart={({ nativeEvent }) => {
        touchRef.current = { x: nativeEvent.pageX, y: nativeEvent.pageY };
      }}
    >
      {props.children({
        ...textProps,
        highlights,
        onRenderedTextChange: setShown,
        onTextPress: onCite && draftKey !== null ? onTextPress : undefined,
        onCodePress: onCite && draftKey !== null ? onCodePress : undefined,
      })}
      {pad && onCite ? (
        <OverlayPortal>
          <QuickAnswerPad
            {...pad}
            touchRef={touchRef}
            onAnswer={answer}
            onComment={setCommenting}
            onClose={() => setPad(null)}
          />
        </OverlayPortal>
      ) : null}
      {commenting && draftKey !== null ? (
        <QuickCommentSheet
          key={draftKey}
          citation={commenting}
          draftKey={draftKey}
          onCite={onCite}
          onClose={() => setCommenting(null)}
        />
      ) : null}
    </View>
  );
}

/** Takes the comment first: the quote enters the draft with it when the sheet closes. */
function QuickCommentSheet(props: {
  readonly citation: AssistantCitation;
  readonly draftKey: string;
  readonly onCite: Cite | undefined;
  readonly onClose: () => void;
}) {
  const { citation, draftKey, onCite, onClose } = props;
  const [draftComment, setDraftComment] = useState("");
  const commentRef = useRef("");
  // The sheet can report one dismissal twice, from its button and from the native side.
  const closedRef = useRef(false);
  if (!onCite) return null;
  const close = (cite: boolean) => {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose();
    if (cite) {
      onCite(withAssistantCitationComment(citation, commentRef.current), { focus: false });
    }
  };
  return (
    <AssistantCitationSheet
      citation={citation}
      autoFocusComment
      initialComment={draftComment}
      onDraftChange={(comment) => {
        setDraftComment(comment);
        commentRef.current = comment;
      }}
      canChangeComment={(comment) =>
        assistantCitationDraftWithinLimit(
          `${getComposerDraftSnapshot(draftKey).text} ${serializeAssistantCitation(withAssistantCitationComment(citation, comment))} `,
        )
      }
      onCommentChange={(comment) => {
        commentRef.current = comment;
      }}
      onClose={() => close(true)}
      onRemove={() => close(false)}
    />
  );
}

interface PadProps {
  /** Where the finger went down, counted from the page. */
  readonly touchRef: RefObject<{ readonly x: number; readonly y: number }>;
  readonly label: string;
  readonly citation: AssistantCitation;
  readonly onAnswer: (citation: AssistantCitation, answer: QuickAnswer) => void;
  readonly onComment: (citation: AssistantCitation) => void;
  readonly onClose: () => void;
}

function QuickAnswerPad(props: PadProps) {
  const gt = useGT();
  const m = useMessages();
  const window = useWindowDimensions();
  const overlayRef = useRef<ViewInstance>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const fit = (center: number, limit: number) =>
    Math.max(PAD_MARGIN, Math.min(center - PAD_SIZE / 2, limit - PAD_SIZE - PAD_MARGIN));
  const buttonStyle = {
    position: "absolute",
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  } as const;
  return (
    <View
      ref={overlayRef}
      collapsable={false}
      className="absolute inset-0"
      onLayout={() =>
        overlayRef.current?.measure((_x, _y, _width, _height, pageX, pageY) => {
          const { x, y } = props.touchRef.current;
          setPlace({ left: fit(x - pageX, window.width), top: fit(y - pageY, window.height) });
        })
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close`}
        className="absolute inset-0"
        onPress={props.onClose}
      />
      {place ? (
        <View
          className="absolute rounded-full border border-border bg-card shadow-md"
          style={{
            width: PAD_SIZE,
            height: PAD_SIZE,
            ...place,
          }}
        >
          {QUICK_ANSWERS.map((answer) => (
            <Pressable
              key={answer}
              accessibilityRole="button"
              accessibilityLabel={m(QUICK_ANSWER_LABELS[answer])}
              style={{ ...buttonStyle, ...BUTTON_PLACES[answer] }}
              onPress={() => {
                void Haptics.selectionAsync();
                props.onClose();
                props.onAnswer(props.citation, answer);
              }}
            >
              <Text
                className="font-t3-semibold text-2xl"
                style={{ color: `rgb(${ANSWER_RGB[answer]})` }}
              >
                {ACTIONS[answer].sign}
              </Text>
            </Pressable>
          ))}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "verb, quote selected text" })`Cite`}
            style={{ ...buttonStyle, left: MIDDLE, top: MIDDLE }}
            onPress={() => {
              props.onClose();
              props.onComment(props.citation);
            }}
          >
            <Text className="font-t3-semibold text-base text-foreground">{props.label}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
