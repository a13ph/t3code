import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { IssueTrackerCredential } from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as Redmine from "./redmine.ts";
import * as Trac from "./trac.ts";

/** Answers each request by `METHOD /path`; anything else is a 404. */
function fake(credential: IssueTrackerCredential, answers: Record<string, (url: URL) => Response>) {
  const seen: string[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        const name = `${request.method} ${url.pathname}`;
        seen.push(name);
        return HttpClientResponse.fromWeb(
          request,
          answers[name]?.(url) ?? new Response("", { status: 404 }),
        );
      }),
    ),
  );
  const host = Layer.succeed(IssueTrackerHost.IssueTrackerHost, {
    credentials: { get: () => Effect.succeedSome(credential) },
  });
  return { seen, layer: Layer.merge(http, host) };
}

const html = (content: string) => () =>
  new Response(`<html><body><div id="content">${content}</div></body></html>`);

const LIST = `<table class="list issues"><tbody>
<tr id="issue-7" class="hascontextmenu issue closed">
  <td class="subject"><a href="/issues/7">Print &amp; export</a></td>
  <td class="status">Done</td>
  <td class="author"><a class="user">Ann Author</a></td>
  <td class="assigned_to"><a class="user">Me Myself</a></td>
  <td class="created_on">02.03.2026 12:00</td>
  <td class="updated_on">02.03.2026 15:04</td>
</tr></tbody></table>
<span class="pagination"><ul class="pages"><li class="next page"><a>Next</a></li></ul></span>`;

const REDMINE = { token: "key", fields: { site: "redmine.example.com" } };
const LIST_INPUT = {
  cwd: "/",
  host: "redmine",
  scope: "all",
  involvement: "all",
  state: "all",
  sort: "updated",
  limit: 25,
} as const;

it.effect("reads a Redmine list and dates it by the feed's UTC time", () => {
  const site = fake(REDMINE, {
    "GET /issues": html(LIST),
    "GET /issues/7.atom": () =>
      new Response("<feed><updated>2026-03-02T11:00:20Z</updated></feed>"),
  });
  return Effect.gen(function* () {
    const tracker = yield* Redmine.make;
    const page = yield* tracker.listIssues(LIST_INPUT);
    expect(page.nextCursor).toBe("2");
    expect(page.items).toMatchObject([
      {
        key: "7",
        title: "Print & export",
        state: { category: "closed", name: "Done" },
        createdAt: "2026-03-02T11:00:00.000Z",
        updatedAt: "2026-03-02T14:04:00.000Z",
        assignees: [{ login: "Me Myself" }],
      },
    ]);
  }).pipe(Effect.provide(site.layer));
});

it.effect("reports an unknown Redmine layout and a sign-in redirect as errors", () => {
  let answer: () => Response = html("<p>redesigned</p>");
  const site = fake(REDMINE, { "GET /issues": () => answer() });
  return Effect.gen(function* () {
    const tracker = yield* Redmine.make;
    expect((yield* Effect.flip(tracker.listIssues(LIST_INPUT))).detail).toContain("layout");
    answer = () => new Response("", { status: 302, headers: { location: "/login?back_url=x" } });
    expect((yield* Effect.flip(tracker.listIssues(LIST_INPUT))).reason).toBe("unauthenticated");
  }).pipe(Effect.provide(site.layer));
});

it.effect("reads a Redmine issue with its notes and changes", () => {
  const site = fake(REDMINE, {
    "GET /issues/7": html(`<div class="issue">
      <div class="subject"><h3>Print &amp; export</h3></div>
      <div data-url="/sections/7/history"></div>
      <div class="author"><a class="user">Ann Author</a>
        <a title="02.03.2026 12:00">x</a> <a title="02.03.2026 15:04">y</a></div>
      <dl><dt>Status</dt><dd>Done</dd></dl>
      <section><h3>Description</h3>
        <div class="wiki"><p>See <a href="/issues/3">#3</a></p><ul><li>one</li></ul></div></section>
    </div>`),
    "GET /sections/7/history": () =>
      new Response(`<div id="change-9" class="journal has-notes">
        <h4><a class="user">Me Myself</a> <a title="02.03.2026 15:04">ago</a></h4>
        <ul class="journal-details"><li><strong>Status</strong> changed</li></ul>
        <div class="wiki journal-note"><p><strong>Fixed</strong></p></div></div>`),
    "GET /issues/7.atom": () =>
      new Response(
        "<feed><updated>2026-03-02T14:04:10Z</updated>" +
          "<entry><updated>2026-03-02T14:04:10Z</updated></entry></feed>",
      ),
  });
  return Effect.gen(function* () {
    const tracker = yield* Redmine.make;
    const issue = yield* tracker.getIssue({ cwd: "/", host: "redmine", scope: "all", key: "7" });
    expect(issue.body).toBe("See [#3](https://redmine.example.com/issues/3)\n\n- one");
    expect(issue.comments).toMatchObject([
      { id: "9", body: "**Fixed**", createdAt: "2026-03-02T14:04:00.000Z" },
    ]);
    expect(issue.events).toMatchObject([{ detail: "Status changed" }]);
  }).pipe(Effect.provide(site.layer));
});

const TRAC = { token: "secret", fields: { site: "https://example.com/trac/proj", username: "me" } };
const when = (iso: string) =>
  `<a class="timeline" href="/trac/proj/timeline?from=${encodeURIComponent(iso)}&amp;precision=second">ago</a>`;
const cookies = (...values: string[]) => {
  const headers = new Headers();
  for (const value of values) headers.append("set-cookie", value);
  return headers;
};

it.effect("signs in to Trac once and reads its ticket list", () => {
  const site = fake(TRAC, {
    "GET /trac/proj/login": () =>
      new Response("", { headers: cookies("trac_form_token=abc; Path=/") }),
    "POST /trac/proj/login": () =>
      new Response("", { status: 303, headers: cookies("trac_auth=xyz; Path=/") }),
    "GET /trac/proj/query": html(`<a href="/trac/proj/logout">out</a>
      <table class="listing tickets"><tbody><tr>
        <td class="id"><a>#4</a></td><td class="summary"><a>Fix the form</a></td>
        <td class="status">new</td><td class="owner">me</td><td class="reporter">ann</td>
        <td class="time">${when("2026-03-02T11:00:00.000Z")}</td>
        <td class="changetime">${when("2026-03-02T14:04:00.000Z")}</td>
        <td class="keywords">print, export</td><td class="resolution">fixed</td>
      </tr></tbody></table>`),
  });
  const input = { ...LIST_INPUT, host: "trac", scope: "proj" };
  return Effect.gen(function* () {
    const tracker = yield* Trac.make;
    const page = yield* tracker.listIssues(input);
    yield* tracker.listIssues(input);
    expect(page.items).toMatchObject([
      {
        key: "4",
        title: "Fix the form",
        state: { category: "closed", name: "new" },
        createdAt: "2026-03-02T11:00:00.000Z",
        labels: [{ name: "print" }, { name: "export" }],
      },
    ]);
    expect(site.seen.filter((name) => name === "POST /trac/proj/login")).toHaveLength(1);
  }).pipe(Effect.provide(site.layer));
});

it.effect("follows a Trac ticket list only as far as its next link", () => {
  const row = `<tr><td class="id">#4</td><td class="summary">Fix the form</td>
    <td class="status">new</td><td class="time">${when("2026-03-02T11:00:00.000Z")}</td>
    <td class="changetime">${when("2026-03-02T14:04:00.000Z")}</td></tr>`;
  const site = fake(TRAC, {
    "GET /trac/proj/login": () =>
      new Response("", { headers: cookies("trac_form_token=abc; Path=/") }),
    "POST /trac/proj/login": () =>
      new Response("", { status: 303, headers: cookies("trac_auth=xyz; Path=/") }),
    // Two full pages; Trac answers the third with an error.
    "GET /trac/proj/query": (url) => {
      const page = Number(url.searchParams.get("page"));
      if (page > 2) return new Response("", { status: 500 });
      const next = page === 1 ? `<link rel="next" href="/trac/proj/query?page=2" />` : "";
      return new Response(`<html><head>${next}</head><body><a href="/trac/proj/logout">out</a>
        <div id="content"><table class="listing tickets"><tbody>${row}</tbody></table></div>
        </body></html>`);
    },
  });
  const input = { ...LIST_INPUT, host: "trac", scope: "proj", limit: 1 };
  return Effect.gen(function* () {
    const tracker = yield* Trac.make;
    const first = yield* tracker.listIssues(input);
    expect(first.nextCursor).toBe("2");
    const second = yield* tracker.listIssues({ ...input, cursor: "2" });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  }).pipe(Effect.provide(site.layer));
});

it("reads ticket and issue links", () => {
  expect(Trac.parseTracTicketUrl(new URL("https://example.com/trac/proj/ticket/4"))).toEqual({
    host: "trac",
    workspace: "example.com/trac/proj",
    scope: "proj",
    key: "4",
  });
  expect(Redmine.parseRedmineIssueUrl(new URL("https://github.com/a/b/issues/4"))).toBeNull();
});
