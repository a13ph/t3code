/**
 * Trac read from its web pages, signed in with the login form, for servers without the XML-RPC
 * plugin. One saved address is one Trac environment, which is the only scope. Read only.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpClientRequest } from "effect/http";
import {
  type IssueActor,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  IssueTrackerKind,
  type StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as Html from "./html.ts";
import * as Web from "./web.ts";

export const KIND = IssueTrackerKind.make("trac");

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KIND,
  displayName: "Trac",
  host: "trac",
  scopeNoun: "environment",
  credential: {
    label: "Password",
    helpUrl: null,
    fields: [
      { key: "site", label: "Address", placeholder: "https://example.com/trac/project" },
      { key: "username", label: "User name", placeholder: null },
    ],
  },
};

const CAPABILITIES: IssueCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

/** An environment is named by the last part of its path, or by the host when it sits at the root. */
const environment = (url: URL) =>
  url.pathname.split("/").findLast((part) => part.length > 0) ?? url.hostname;

const workspaceOf = (url: URL) => `${url.host}${url.pathname.replace(/\/+$/u, "")}`;

/** `https://<site>/<environment>/ticket/<n>`. */
export function parseTracTicketUrl(url: URL) {
  const match = /^(.*)\/ticket\/([1-9]\d*)$/u.exec(url.pathname);
  if (url.protocol !== "https:" || match === null) return null;
  const root = new URL(match[1] || "/", url);
  return {
    host: DESCRIPTOR.host,
    workspace: workspaceOf(root),
    scope: environment(root),
    key: match[2]!,
  };
}

/** The full time behind a "5 months ago" link, which Trac carries in its timeline address. */
function stamp(root: Html.Node | undefined): string | null {
  const link = Html.first(root, "a.timeline");
  const href = link && Html.attr(link, "href");
  const from =
    href === undefined ? null : URL.parse(href, "https://trac.invalid")?.searchParams.get("from");
  const time = from == null ? Number.NaN : Date.parse(from);
  return Number.isNaN(time) ? null : DateTime.formatIso(DateTime.makeUnsafe(time));
}

const actorNamed = (name: string): IssueActor | null =>
  name ? { login: name, name, avatarUrl: null } : null;

/** The rows of a ticket query, or null when the page is not one. */
export function parseQuery(body: string, base: string): TrackerIssueSummary[] | null {
  const content = Html.first(Html.parsePage(body), "div#content");
  const table = Html.first(content, "table.tickets");
  if (table === undefined) return null;
  const items: TrackerIssueSummary[] = [];
  const rows = Html.all(Html.first(table, "tbody"), "tr");
  for (const row of rows) {
    const cell = (name: string) => Html.first(row, `td.${name}`);
    if (cell("summary") === undefined) {
      // The empty query has one cell spanning the result columns.
      const cells = Html.all(row, "td");
      return rows.length === 1 &&
        cells.length === 1 &&
        cell("id") === undefined &&
        Html.attr(cells[0], "colspan") !== undefined
        ? []
        : null;
    }
    const key = /(\d+)/u.exec(Html.text(cell("id")))?.[1];
    const title = Html.text(cell("summary"));
    const status = Html.text(cell("status"));
    const createdAt = stamp(cell("time"));
    const updatedAt = stamp(cell("changetime"));
    if (key === undefined || !title || !status || createdAt === null || updatedAt === null) {
      return null;
    }
    // A custom workflow may have no `closed` status; a finished ticket still has a resolution.
    const closed = status === "closed" || Html.text(cell("resolution")) !== "";
    const owner = actorNamed(Html.text(cell("owner")));
    items.push({
      key,
      displayKey: `#${key}`,
      title,
      url: `${base}/ticket/${key}`,
      author: actorNamed(Html.text(cell("reporter"))),
      state: { category: closed ? "closed" : "open", name: status },
      createdAt,
      updatedAt,
      closedAt: closed ? updatedAt : null,
      assignees: owner === null ? [] : [owner],
      labels: Html.text(cell("keywords"))
        .split(/[\s,]+/u)
        .filter((word) => word.length > 0)
        .map((name) => ({ name, color: null })),
      commentCount: 0,
    });
  }
  return items;
}

/** A ticket page, or null when the parts every ticket has are not there. */
export function parseTicket(body: string, base: string, key: string) {
  const content = Html.first(Html.parsePage(body), "div#content");
  const ticket = Html.first(content, "div#ticket");
  const title = Html.text(Html.first(ticket, "span.summary"));
  const status = Html.text(Html.first(ticket, "span.trac-status"));
  // "Opened 2 years ago" comes first, then "Closed" or "Last modified".
  const dates = Html.all(Html.first(ticket, "div.date"), "p").map(stamp);
  const createdAt = dates[0];
  if (!title || !status || createdAt == null) return null;
  const updatedAt = dates.findLast((date) => date !== null) ?? createdAt;
  const property = (name: string) => {
    const table = Html.first(ticket, "table.properties");
    for (const row of Html.all(table, "tr")) {
      const cells = "childNodes" in row ? row.childNodes : [];
      for (const [index, cell] of cells.entries()) {
        if ("tagName" in cell && Html.attr(cell, "id") === `h_${name}`) {
          const value = cells.slice(index + 1).find((next) => "tagName" in next);
          return Html.text(value);
        }
      }
    }
    return "";
  };

  const comments: IssueComment[] = [];
  const events: IssueEvent[] = [];
  const url = `${base}/ticket/${key}`;
  for (const [index, change] of Html.all(
    Html.first(content, "div#changelog"),
    "div.change",
  ).entries()) {
    const header = Html.first(change, "h3");
    const at = stamp(header);
    if (at === null) continue;
    const author = actorNamed(Html.text(Html.first(header, "span.trac-author")));
    const number = /comment:(\d+)/u.exec(
      Html.attr(Html.first(header, "span.cnum") ?? (change as Html.Element), "id") ?? "",
    )?.[1];
    const id = number ?? `change-${index}`;
    const note = Html.markdown(Html.first(change, "div.comment"), base);
    if (note) {
      comments.push({
        id,
        author,
        body: note,
        createdAt: at,
        url: number === undefined ? url : `${url}#comment:${number}`,
      });
    }
    Html.all(Html.first(change, "ul.changes"), "li").forEach((item, position) =>
      events.push({
        id: `${id}:${position}`,
        kind: "state-changed",
        actor: author,
        createdAt: at,
        detail: Html.text(item) || null,
      }),
    );
  }

  const owner = actorNamed(property("owner"));
  const closed =
    Html.first(ticket, "span.trac-resolution") !== undefined ||
    status.replace(/[()]/gu, "").split(" ")[0] === "closed";
  return {
    key,
    displayKey: `#${key}`,
    title,
    url,
    author: actorNamed(property("reporter")),
    state: {
      category: closed ? ("closed" as const) : ("open" as const),
      name: status.replace(/[()]/gu, ""),
    },
    createdAt,
    updatedAt,
    closedAt: closed ? updatedAt : null,
    assignees: owner === null ? [] : [owner],
    labels: property("keywords")
      .split(/[\s,]+/u)
      .filter((word) => word.length > 0)
      .map((name) => ({ name, color: null })),
    commentCount: comments.length,
    body: Html.markdown(Html.first(Html.first(ticket, "div.description"), "div.searchable"), base),
    comments,
    events,
  };
}

/** Trac reads `&` and `|` in a filter value as its own syntax. */
const literal = (value: string) => value.replace(/[\\&|]/gu, "\\$&");

export const make = Effect.gen(function* () {
  const web = yield* Web.make(KIND, "Trac");
  // Signed-in cookies, by the address, user and password that earned them.
  const sessions = new Map<string, string>();

  const cookieHeader = (cookies: ReadonlyArray<readonly [string, string]>) =>
    cookies.map(([name, value]) => `${name}=${value}`).join("; ");

  const login = Effect.fn("TracIssueTracker.login")(function* (
    operation: string,
    base: string,
    username: string,
    password: string,
  ) {
    const form = yield* web.send(operation, HttpClientRequest.get(`${base}/login`));
    const token = form.cookies.find(([name]) => name === "trac_form_token");
    if (form.status !== 200 || token === undefined) {
      return yield* Web.fail(KIND, operation, "failed", "This address shows no Trac sign-in form.");
    }
    const answer = yield* web.send(
      operation,
      HttpClientRequest.post(`${base}/login`).pipe(
        HttpClientRequest.setHeader("cookie", cookieHeader(form.cookies)),
        HttpClientRequest.bodyUrlParams({
          user: username,
          username,
          password,
          __FORM_TOKEN: token[1],
          referer: `${base}/`,
        }),
      ),
    );
    if (!answer.cookies.some(([name]) => name === "trac_auth")) {
      return yield* Web.fail(
        KIND,
        operation,
        "unauthenticated",
        "Trac rejected the user name or password.",
      );
    }
    return cookieHeader([...form.cookies, ...answer.cookies]);
  });

  const get = Effect.fn("TracIssueTracker.get")(function* (
    operation: string,
    path: string,
    credential?: IssueTrackerCredential,
  ) {
    const saved = credential ?? (yield* web.stored(operation));
    const url = yield* web.site(operation, saved);
    const base = Web.siteBase(url);
    const username = saved.fields["username"]?.trim() ?? "";
    const id = `${base}\n${username}\n${saved.token}`;
    const attempt = (cookie: string) =>
      web.send(
        operation,
        HttpClientRequest.get(`${base}${path}`).pipe(HttpClientRequest.setHeader("cookie", cookie)),
      );
    const fresh = login(operation, base, username, saved.token).pipe(
      Effect.tap((cookie) => Effect.sync(() => sessions.set(id, cookie))),
    );
    const kept = sessions.get(id);
    let answer = yield* attempt(kept ?? (yield* fresh));
    // An expired session shows a refusal or the anonymous page: sign in once more.
    if (kept !== undefined && (answer.status !== 200 || !/\/logout\b/u.test(answer.body))) {
      answer = yield* attempt(yield* fresh);
    }
    const body = yield* web.page(operation, answer);
    return { base, url, username, body };
  });

  const requireScope = (operation: string, url: URL, scope: string) =>
    scope.toLowerCase() === environment(url).toLowerCase()
      ? Effect.void
      : Effect.fail(
          Web.fail(
            KIND,
            operation,
            "not-found",
            `The saved Trac address does not serve "${scope}".`,
          ),
        );

  const api: StandaloneIssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    parseIssueUrl: parseTracTicketUrl,

    probeCredential: (credential) =>
      get("probeCredential", "/prefs", credential).pipe(
        Effect.map(({ url, username }) => ({
          account: username,
          workspace: workspaceOf(url),
          scopes: [{ key: environment(url), name: environment(url) }],
        })),
      ),

    getViewer: () =>
      web.stored("getViewer").pipe(Effect.map((saved) => saved.fields["username"]?.trim() ?? "")),

    listIssues: Effect.fn("TracIssueTracker.listIssues")(function* (input) {
      const operation = "listIssues";
      const saved = yield* web.stored(operation);
      yield* requireScope(operation, yield* web.site(operation, saved), input.scope);
      const page = /^[1-9]\d*$/u.test(input.cursor ?? "") ? Number(input.cursor) : 1;
      const params = new URLSearchParams({
        max: String(input.limit),
        page: String(page),
        order: input.sort === "created" ? "time" : "changetime",
        desc: "1",
      });
      for (const column of [
        "summary",
        "status",
        "owner",
        "reporter",
        "time",
        "changetime",
        "keywords",
        "resolution",
      ]) {
        params.append("col", column);
      }
      // Empty, or anything but empty.
      if (input.state === "open") params.append("resolution", "");
      if (input.state === "closed") params.append("resolution", "!");
      const viewer = input.involvement === "all" ? "" : literal(input.viewer);
      if (input.involvement === "assigned") params.append("owner", viewer);
      if (input.involvement === "authored") params.append("reporter", viewer);
      // Trac keeps no list of mentions; the CC list is its nearest.
      if (input.involvement === "mentioned") params.append("cc", `~${viewer}`);
      if (input.assignee !== undefined) params.append("owner", literal(input.assignee));
      for (const label of input.labels ?? []) params.append("keywords", `~${literal(label)}`);
      const query = input.query?.trim();
      if (query) {
        const number = /^#?([1-9]\d*)$/u.exec(query)?.[1];
        if (number === undefined) params.append("summary", `~${literal(query)}`);
        else params.append("id", number);
      }
      const answer = yield* get(operation, `/query?${params.toString()}`, saved).pipe(
        Effect.map((result) => ({ base: result.base, body: result.body })),
        // Trac answers a page past the last with an error.
        Effect.catchIf(
          (error) => page > 1 && error.reason === "failed",
          () => Effect.succeed(null),
        ),
      );
      if (answer === null) return { items: [], nextCursor: null };
      const items = parseQuery(answer.body, answer.base);
      if (items === null) return yield* web.unreadable(operation);
      return { items, nextCursor: items.length === input.limit ? String(page + 1) : null };
    }),

    getIssue: Effect.fn("TracIssueTracker.getIssue")(function* (input) {
      const operation = "getIssue";
      if (!/^[1-9]\d*$/u.test(input.key)) {
        return yield* Web.fail(KIND, operation, "not-found", `"${input.key}" is not a ticket.`);
      }
      const { base, url, username, body } = yield* get(operation, `/ticket/${input.key}`);
      yield* requireScope(operation, url, input.scope);
      const ticket = parseTicket(body, base, input.key);
      if (ticket === null) return yield* web.unreadable(operation);
      return {
        ...ticket,
        viewer: username,
        viewerPermissions: {
          setState: false,
          comment: false,
          edit: false,
          labels: false,
          assignees: false,
        },
        states: [ticket.state],
        commentsCursor: null,
        linkedPullRequests: [],
      };
    }),

    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  };
  return api;
});
