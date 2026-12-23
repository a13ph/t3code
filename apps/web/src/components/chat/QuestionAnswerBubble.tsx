import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import { questionAnswerMarkdown } from "@t3tools/client-runtime/work-log/user-input";
import { useGT } from "gt-react";
import { type ComponentType, use } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { cn } from "../../lib/utils";
import { MessageAuthorHeading } from "./TimelineRowParts";
import { TimelineRowCtx } from "./timelineRowContext";
import type { QuestionAnswerTimelineRow } from "./timelineQuestionAnswerRow";

/**
 * An answered question, drawn as your own message so the turn reads as split there. Each
 * question shows as a quote above its answer.
 */
export function QuestionAnswerBubble({
  row,
  className,
  MessageBody,
}: {
  row: QuestionAnswerTimelineRow;
  className: string;
  MessageBody: ComponentType<{
    text: string;
    skills: ReadonlyArray<ProviderMentionSkill>;
    markdownCwd: string | undefined;
  }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const attachments = row.answers.flatMap((item) => item.attachments);
  const urls = useAssetUrls(
    ctx.activeThreadEnvironmentId,
    attachments.map((attachment) => ({
      _tag: "attachment" as const,
      attachmentId: attachment.id,
    })),
  );
  return (
    <div className="flex flex-col items-end" data-question-answer="">
      <div
        className={cn(
          "min-w-0 max-w-[80%] space-y-2 rounded-2xl bg-message p-3 text-message-foreground",
          className,
        )}
        data-user-message-bubble=""
      >
        <MessageAuthorHeading>
          {gt({ context: "author of the user's own message" })`You`}
        </MessageAuthorHeading>
        {row.answers.map((item) => (
          <div key={item.id} className="space-y-1">
            {questionAnswerMarkdown(item) ? (
              <div data-thread-find-text="true">
                <MessageBody
                  text={questionAnswerMarkdown(item)}
                  skills={ctx.skills}
                  markdownCwd={ctx.markdownCwd}
                />
              </div>
            ) : null}
            {item.attachments.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {item.attachments.map((attachment) => {
                  const url = urls[attachments.indexOf(attachment)];
                  return (
                    <a
                      key={attachment.id}
                      href={url ?? undefined}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sm underline"
                    >
                      {attachment.type === "image" && url ? (
                        <img
                          src={url}
                          alt={attachment.name}
                          className="h-20 max-w-32 rounded object-contain"
                        />
                      ) : (
                        attachment.name
                      )}
                    </a>
                  );
                })}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
