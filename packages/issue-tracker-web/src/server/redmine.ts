/**
 * Redmine read from its web pages, for servers whose REST API is closed. The API key is accepted
 * on the pages too. A scope is a project identifier, or `all`. Read only.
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
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as Html from "./html.ts";
import * as Web from "./web.ts";

export const KIND = IssueTrackerKind.make("redmine");
export const ALL_PROJECTS = "all";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: KIND,
  displayName: "Redmine",
  host: "redmine",
  scopeNoun: "project",
  credential: {
    label: "API access key",
    helpUrl: null,
    fields: [{ key: "site", label: "Address", placeholder: "https://redmine.example.com" }],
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

/** `https://<site>/issues/<n>`. The URL names no project, so it resolves in `all`. */
export function parseRedmineIssueUrl(url: URL) {
  const key = /^\/issues\/([1-9]\d*)$/u.exec(url.pathname)?.[1];
  return url.protocol !== "https:" || key === undefined
    ? null
    : { host: DESCRIPTOR.host, workspace: url.host, scope: ALL_PROJECTS, key };
}

/** Redmine prints `31.12.2026 23:59` or `2026-12-31 23:59` in the account's zone, unnamed. */
export function wallClock(value: string): number | null {
  const dotted = /(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})/u.exec(value);
  if (dotted !== null) {
    const [, day, month, year, hour, minute] = dotted.map(Number);
    return Date.UTC(year!, month! - 1, day!, hour!, minute!);
  }
  const dashed = /(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/u.exec(value);
  if (dashed === null) return null;
  const [, year, month, day, hour, minute] = dashed.map(Number);
  return Date.UTC(year!, month! - 1, day!, hour!, minute!);
}

const QUARTER = 15 * 60_000;

/**
 * How far the printed clock runs ahead of UTC, from one moment printed on a page and given in
 * UTC by the Atom feed. Null when the two are not a whole zone apart, so not the same moment.
 */
export function clockOffset(printed: number, atomUpdated: string): number | null {
  const utc = Date.parse(atomUpdated);
  if (Number.isNaN(utc)) return null;
  const offset = Math.round((printed - utc) / QUARTER) * QUARTER;
  // The page drops the seconds.
  const same = Math.abs(printed - utc - offset) < 2 * 60_000;
  return same && Math.abs(offset) <= 14 * 3_600_000 ? offset : null;
}

/** When a history entry was made, as its header prints it. */
const journalTime = (journal: Html.Element) =>
  Html.all(Html.first(journal, "h4"), "a")
    .map((link) => wallClock(Html.attr(link, "title") ?? ""))
    .find((value) => value !== null) ?? null;

/**
 * The offset, from an issue's feed: its newest entry is the page's newest history entry, and a
 * feed with no entry is dated by the issue's creation. `history` is the page that lists them.
 */
export function feedOffset(feed: string, history: string, created: number): number | null {
  const entries = [...feed.matchAll(/<entry>[\s\S]*?<updated>([^<]+)<\/updated>/gu)].map(
    (match) => match[1]!,
  );
  if (entries.length === 0) {
    const updated = /<updated>([^<]+)<\/updated>/u.exec(feed)?.[1];
    return updated === undefined ? null : clockOffset(created, updated);
  }
  const times = Html.all(Html.parsePage(history), "div.journal").flatMap((journal) => {
    const time = journalTime(journal);
    return time === null ? [] : [time];
  });
  return times.length === 0 ? null : clockOffset(Math.max(...times), entries.toSorted().at(-1)!);
}

const iso = (printed: number, offset: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(printed - offset));

const actor = (element: Html.Element | undefined): IssueActor | null => {
  const name = Html.text(element);
  return name ? { login: name, name, avatarUrl: null } : null;
};

interface Row {
  readonly key: string;
  readonly closed: boolean;
  readonly title: string;
  readonly status: string;
  readonly author: IssueActor | null;
  readonly assignee: IssueActor | null;
  readonly created: number;
  readonly updated: number;
}

/** The rows of an issue list, or null when the page is not one. */
export function parseIssueList(body: string): { rows: Row[]; more: boolean } | null {
  const content = Html.first(Html.parsePage(body), "div#content");
  const table = Html.first(content, "table.issues");
  // A list with no match draws `p.nodata` in place of the table.
  if (table === undefined) {
    return Html.first(content, "p.nodata") === undefined ? null : { rows: [], more: false };
  }
  const rows: Row[] = [];
  for (const row of Html.all(table, "tr")) {
    if (!Html.first(row, "td")) continue;
    if (!Html.classes(row).includes("issue")) return null;
    const key = /^issue-(\d+)$/u.exec(Html.attr(row, "id") ?? "")?.[1];
    const title = Html.text(Html.first(Html.first(row, "td.subject"), "a"));
    const status = Html.text(Html.first(row, "td.status"));
    const updated = wallClock(Html.text(Html.first(row, "td.updated_on")));
    const created = wallClock(Html.text(Html.first(row, "td.created_on")));
    if (key === undefined || !title || !status || updated === null || created === null) return null;
    rows.push({
      key,
      closed: Html.classes(row).includes("closed"),
      title,
      status,
      author: actor(Html.first(row, "td.author")),
      assignee: actor(Html.first(row, "td.assigned_to")),
      created,
      updated,
    });
  }
  if (rows.length === 0) return null;
  return { rows, more: Html.first(content, "li.next") !== undefined };
}

/** An issue page, or null when the parts every issue has are not there. */
export function parseIssuePage(body: string, base: string) {
  const content = Html.first(Html.parsePage(body), "div#content");
  const issue = Html.first(content, "div.issue");
  const title = Html.text(Html.first(Html.first(issue, "div.subject"), "h3"));
  const stamps = Html.all(Html.first(issue, "div.author"), "a").flatMap((link) => {
    const value = wallClock(Html.attr(link, "title") ?? "");
    return value === null ? [] : [value];
  });
  if (issue === undefined || !title || stamps.length === 0) return null;
  // Labelled values: `dt` and `dd` pairs, or stock Redmine's `div.label` and `div.value`. A theme
  // may wrap each pair in a `div` or leave some bare in the list.
  const fields = new Map<string, Html.Element>();
  const put = (label: string, value: Html.Element | undefined) => {
    if (label && value) fields.set(label.replace(/:$/u, ""), value);
  };
  for (const list of Html.all(issue, "")) {
    let label = "";
    for (const child of Html.elements(list)) {
      if (child.tagName === "dt") label = Html.text(child);
      else if (child.tagName === "dd") put(label, child);
    }
  }
  for (const attribute of Html.all(issue, "div.attribute")) {
    put(Html.text(Html.first(attribute, "div.label")), Html.first(attribute, "div.value"));
  }
  const field = (...labels: string[]) =>
    labels.map((label) => fields.get(label)).find((value) => value !== undefined);
  const status = Html.text(field("Статус", "Status"));
  if (!status) return null;
  // The wiki text beside a "Description" heading, whatever wraps the two.
  const description = Html.all(issue, "")
    .filter((section) =>
      Html.elements(section).some(
        (child) =>
          /^(h[2-4]|p)$/u.test(child.tagName) && /^(Описание|Description)$/u.test(Html.text(child)),
      ),
    )
    .map((section) => Html.first(section, "div.wiki"))
    .find((wiki) => wiki !== undefined);
  return {
    title,
    status,
    closed: Html.classes(issue).includes("closed"),
    author: actor(Html.first(Html.first(issue, "div.author"), "a.user")),
    assignee: actor(Html.first(field("Назначена", "Assignee"), "a.user")),
    created: stamps[0]!,
    updated: stamps.at(-1)!,
    body: Html.markdown(description, base),
  };
}

/**
 * The path, under `base`, of the history a page loads apart from itself, as its `data-url` names
 * it. Null when the history is inline, as stock Redmine draws it. Only an address under `base` is
 * followed, since the key rides on the request.
 */
export function historyPath(body: string, base: string, key: string): string | null {
  for (const element of Html.all(Html.parsePage(body), "div")) {
    const link = Html.attr(element, "data-url");
    if (link === undefined) continue;
    const target = URL.parse(link, `${base}/`);
    if (
      target !== null &&
      target.href.startsWith(`${base}/`) &&
      target.pathname.endsWith(`/${key}/history`)
    ) {
      // The page may name the history bare or with a tab; the notes tab has all of it.
      target.search = "?tab=notes";
      return target.href.slice(base.length);
    }
  }
  return null;
}

/** The history tab: notes become comments, field changes become events. Oldest first. */
export function parseHistory(body: string, base: string, issueUrl: string, offset: number) {
  const comments: IssueComment[] = [];
  const events: IssueEvent[] = [];
  for (const journal of Html.all(Html.parsePage(body), "div.journal")) {
    const id = /^change-(\d+)$/u.exec(Html.attr(journal, "id") ?? "")?.[1];
    const header = Html.first(journal, "h4");
    const printed = journalTime(journal);
    if (id === undefined || printed === null) return null;
    const author = actor(Html.first(header, "a.user"));
    const createdAt = iso(printed, offset);
    const note = Html.markdown(Html.first(journal, "div.wiki"), base);
    if (note) {
      comments.push({
        id,
        author,
        body: note,
        createdAt,
        url: `${issueUrl}#change-${id}`,
        ...(Html.classes(journal).includes("private-notes") ? { internal: true } : {}),
      });
    }
    const changes = Html.all(
      Html.first(journal, "ul.details") ?? Html.first(journal, "ul.journal-details"),
      "li",
    );
    changes.forEach((change, index) =>
      events.push({
        id: `${id}:${index}`,
        kind: "state-changed",
        actor: author,
        createdAt,
        detail: Html.text(change) || null,
      }),
    );
  }
  return { comments, events };
}

export const make = Effect.gen(function* () {
  const web = yield* Web.make(KIND, "Redmine");

  const get = Effect.fn("RedmineIssueTracker.get")(function* (
    operation: string,
    path: string,
    credential?: IssueTrackerCredential,
  ): Effect.fn.Return<{ readonly base: string; readonly body: string }, IssueTrackerError> {
    const saved = credential ?? (yield* web.stored(operation));
    const base = Web.siteBase(yield* web.site(operation, saved));
    const answer = yield* web.send(
      operation,
      HttpClientRequest.get(`${base}${path}`).pipe(
        HttpClientRequest.setHeader("x-redmine-api-key", saved.token),
      ),
    );
    return { base, body: yield* web.page(operation, answer) };
  });

  /** The page that lists an issue's history: the one it links, or else itself. */
  const historyOf = Effect.fn("RedmineIssueTracker.historyOf")(function* (
    operation: string,
    base: string,
    key: string,
    page: string,
  ) {
    const path = historyPath(page, base, key);
    return path === null ? page : (yield* get(operation, path)).body;
  });

  // Measured once for each address, then kept.
  const offsets = new Map<string, number>();
  const offsetFor = Effect.fn("RedmineIssueTracker.offsetFor")(function* (
    operation: string,
    base: string,
    key: string,
    created: number,
  ) {
    const known = offsets.get(base);
    if (known !== undefined) return known;
    const feed = (yield* get(operation, `/issues/${key}.atom`)).body;
    let history = "";
    if (feed.includes("<entry>")) {
      const page = yield* get(operation, `/issues/${key}`);
      history = yield* historyOf(operation, base, key, page.body);
    }
    const offset = feedOffset(feed, history, created);
    if (offset === null) return 0;
    offsets.set(base, offset);
    return offset;
  });

  const me = Effect.fn("RedmineIssueTracker.me")(function* (
    operation: string,
    credential?: IssueTrackerCredential,
  ) {
    const { body } = yield* get(operation, "/users/current", credential);
    const content = Html.first(Html.parsePage(body), "div#content");
    const name = Html.text(Html.first(content, "h2"));
    if (!name) return yield* web.unreadable(operation);
    const projects = Html.all(Html.first(content, "table.projects"), "td.name").flatMap((cell) => {
      const link = Html.first(cell, "a");
      const identifier = /\/projects\/([^/?#]+)$/u.exec(
        (link && Html.attr(link, "href")) ?? "",
      )?.[1];
      const title = Html.text(link);
      return identifier === undefined || !title ? [] : [{ key: identifier, name: title }];
    });
    return { name, projects };
  });

  const requireKey = (operation: string, key: string) =>
    /^[1-9]\d*$/u.test(key)
      ? Effect.succeed(key)
      : Effect.fail(Web.fail(KIND, operation, "not-found", `"${key}" is not a Redmine issue.`));

  const read = Effect.fn("RedmineIssueTracker.read")(function* (operation: string, key: string) {
    yield* requireKey(operation, key);
    const { base, body } = yield* get(operation, `/issues/${key}`);
    const history = yield* historyOf(operation, base, key, body);
    const issue = parseIssuePage(body, base);
    if (issue === null) return yield* web.unreadable(operation);
    const offset = yield* offsetFor(operation, base, key, issue.created);
    const url = `${base}/issues/${key}`;
    const parsed = parseHistory(history, base, url, offset);
    if (parsed === null) return yield* web.unreadable(operation);
    const { comments, events } = parsed;
    return { issue, comments, events, url, offset };
  });

  const summary = (row: Row, base: string, offset: number): TrackerIssueSummary => ({
    key: row.key,
    displayKey: `#${row.key}`,
    title: row.title,
    url: `${base}/issues/${row.key}`,
    author: row.author,
    state: { category: row.closed ? "closed" : "open", name: row.status },
    createdAt: iso(row.created, offset),
    updatedAt: iso(row.updated, offset),
    closedAt: row.closed ? iso(row.updated, offset) : null,
    assignees: row.assignee === null ? [] : [row.assignee],
    labels: [],
    commentCount: 0,
  });

  const api: StandaloneIssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    standalone: DESCRIPTOR,
    parseIssueUrl: parseRedmineIssueUrl,

    probeCredential: Effect.fn("RedmineIssueTracker.probeCredential")(function* (credential) {
      const account = yield* me("probeCredential", credential);
      const url = yield* web.site("probeCredential", credential);
      return {
        account: account.name,
        workspace: url.host,
        scopes: [{ key: ALL_PROJECTS, name: "All projects" }, ...account.projects],
      };
    }),

    getViewer: () => me("getViewer").pipe(Effect.map((account) => account.name)),

    listIssues: Effect.fn("RedmineIssueTracker.listIssues")(function* (input) {
      const operation = "listIssues";
      if ((input.labels?.length ?? 0) > 0) return { items: [], nextCursor: null };
      if (input.assignee !== undefined && input.assignee !== (yield* me(operation)).name) {
        return yield* Web.fail(
          KIND,
          operation,
          "failed",
          "Redmine issues can only be filtered to your own assignments.",
        );
      }
      const page = /^[1-9]\d*$/u.test(input.cursor ?? "") ? Number(input.cursor) : 1;
      const params = new URLSearchParams({
        set_filter: "1",
        sort: `${input.sort === "created" ? "created_on" : "updated_on"}:desc`,
        per_page: String(input.limit),
        page: String(page),
      });
      const filter = (name: string, operator: string, value?: string) => {
        params.append("f[]", name);
        params.set(`op[${name}]`, operator);
        if (value !== undefined) params.append(`v[${name}][]`, value);
      };
      filter("status_id", { open: "o", closed: "c", all: "*" }[input.state]);
      if (input.assignee !== undefined || input.involvement === "assigned") {
        filter("assigned_to_id", "=", "me");
      }
      if (input.involvement === "authored") filter("author_id", "=", "me");
      // Redmine keeps no list of mentions; watching is its nearest.
      if (input.involvement === "mentioned") filter("watcher_id", "=", "me");
      const query = input.query?.trim();
      if (query) {
        const number = /^#?([1-9]\d*)$/u.exec(query)?.[1];
        if (number === undefined) filter("subject", "~", query);
        else filter("issue_id", "=", number);
      }
      for (const column of [
        "subject",
        "status",
        "author",
        "assigned_to",
        "created_on",
        "updated_on",
      ]) {
        params.append("c[]", column);
      }
      const root =
        input.scope === ALL_PROJECTS ? "" : `/projects/${encodeURIComponent(input.scope)}`;
      const { base, body } = yield* get(operation, `${root}/issues?${params.toString()}`);
      const list = parseIssueList(body);
      if (list === null) return yield* web.unreadable(operation);
      const newest = list.rows[0];
      const offset =
        newest === undefined ? 0 : yield* offsetFor(operation, base, newest.key, newest.created);
      return {
        items: list.rows.map((row) => summary(row, base, offset)),
        nextCursor: list.more ? String(page + 1) : null,
      };
    }),

    getIssue: Effect.fn("RedmineIssueTracker.getIssue")(function* (input) {
      const [{ issue, comments, events, url, offset }, account] = yield* Effect.all(
        [read("getIssue", input.key), me("getIssue").pipe(Effect.orElseSucceed(() => null))],
        { concurrency: 2 },
      );
      const state = {
        category: issue.closed ? ("closed" as const) : ("open" as const),
        name: issue.status,
      };
      return {
        key: input.key,
        displayKey: `#${input.key}`,
        title: issue.title,
        url,
        author: issue.author,
        state,
        createdAt: iso(issue.created, offset),
        updatedAt: iso(issue.updated, offset),
        closedAt: issue.closed ? iso(issue.updated, offset) : null,
        assignees: issue.assignee === null ? [] : [issue.assignee],
        labels: [],
        commentCount: comments.length,
        body: issue.body,
        viewer: account?.name ?? null,
        viewerPermissions: {
          setState: false,
          comment: false,
          edit: false,
          labels: false,
          assignees: false,
        },
        states: [state],
        comments,
        commentsCursor: null,
        events,
        linkedPullRequests: [],
      };
    }),

    // The history comes whole with the issue, so there is never an older page.
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  };
  return api;
});
