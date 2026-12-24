/** One request to a tracker read as a browser would, and the failures both trackers share. */
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { IssueTrackerKind } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

export function fail(
  tracker: IssueTrackerKind,
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  cause?: unknown,
) {
  return new IssueTrackerError({
    tracker,
    operation,
    reason,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** The saved address as `https://host[/path]`. Https only: the secret rides on every request. */
export function siteUrl(site: string): URL | null {
  const trimmed = site.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (url === null || url.protocol !== "https:" || !url.hostname.includes(".")) return null;
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url;
}

/** `siteUrl` as the string paths are appended to. */
export const siteBase = (url: URL) => url.href.replace(/\/$/u, "");

export interface Answer {
  readonly status: number;
  readonly location: string | undefined;
  readonly body: string;
  /** `name=value` of every cookie the answer set. */
  readonly cookies: ReadonlyArray<readonly [string, string]>;
}

export const make = Effect.fn("IssueTrackerWeb.make")(function* (
  kind: IssueTrackerKind,
  name: string,
) {
  const client = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  const stored = (operation: string) =>
    host.credentials
      .get(kind)
      .pipe(
        Effect.flatMap(
          Effect.fromOption(() =>
            fail(kind, operation, "unauthenticated", `${name} is not connected on this server.`),
          ),
        ),
      );

  const site = (operation: string, credential: IssueTrackerCredential) => {
    const url = siteUrl(credential.fields["site"] ?? "");
    return url === null
      ? Effect.fail(
          fail(kind, operation, "unauthenticated", `Enter the ${name} address, starting https://.`),
        )
      : Effect.succeed(url);
  };

  // Redirects are never followed: fetch would carry the key to wherever one points.
  const send = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        response.text.pipe(
          Effect.map((body): Answer => ({
            status: response.status,
            location: response.headers["location"],
            body,
            cookies: Object.values(response.cookies.cookies).map(
              (cookie) => [cookie.name, cookie.valueEncoded] as const,
            ),
          })),
        ),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.mapError((cause) =>
        fail(kind, operation, "failed", `${name} could not be reached.`, cause),
      ),
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(fail(kind, operation, "failed", `${name} did not answer in 30 seconds.`)),
      }),
    );

  /** The answer for a page that must be there. A sign-in redirect is a refused credential. */
  const page = (operation: string, answer: Answer) => {
    if (answer.status === 200) return Effect.succeed(answer.body);
    const signIn = answer.status === 401 || /\/login\b/u.test(answer.location ?? "");
    return Effect.fail(
      signIn
        ? fail(kind, operation, "unauthenticated", `${name} did not accept the saved sign-in.`)
        : answer.status === 404
          ? fail(kind, operation, "not-found", `${name} has nothing at that address.`)
          : fail(kind, operation, "failed", `${name} returned HTTP ${answer.status}.`),
    );
  };

  /** A page whose layout is not the one read here is an error, never an empty result. */
  const unreadable = (operation: string) =>
    fail(
      kind,
      operation,
      "failed",
      `T3 Code could not read this ${name} page. Its layout may have changed.`,
    );

  return { stored, site, send, page, unreadable };
});
