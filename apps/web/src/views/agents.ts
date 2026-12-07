/**
 * The agents page: mint a token for one repository, hand it to a hook, revoke it.
 *
 * This is the browser half of ADR 0004. It decides nothing: which offices are offered
 * is `GET /offices` (what this account can *read*), and whether a token is minted is
 * the api asking GitHub whether the account can *write*. The page cannot know the
 * second in advance and does not pretend to — a refusal is explained, not prevented.
 *
 * The token exists in this tab exactly once, in the answer to the mint. It is held in
 * a variable until the reader leaves the page and is never stored, logged or put in
 * the URL.
 */

import { ApiError, type AgentTokenSummary, type MintedAgentToken, type OfficeSummary } from "../api.js";
import { AGENT_NAME, HOOKS, PROVIDERS, dateText, hookAccepts, installCommands, mintFailureText } from "../agents.js";
import { el } from "../dom.js";
import { NO_SIGN_IN, signInPath } from "../endpoints.js";
import { officePagePath } from "../route.js";
import { header, type View, type ViewContext } from "./buildings.js";
import { empty, failure, onRetry, skeleton } from "./states.js";

const BLURB =
  "Your coding agent, as a robot at your desk. It reports the tool it is using and a short target " +
  "— a file's path, a command's name — and nothing of what it reads or writes.";

export function renderAgents(ctx: ViewContext): View {
  const head = (): HTMLElement => header("Agents", BLURB);
  let cancelled = false;
  const view: View = {
    dispose: () => {
      cancelled = true;
    },
  };

  if (!ctx.viewer && !ctx.signIn) {
    ctx.mount.replaceChildren(head(), empty({ title: "Agents are not switched on here", body: `An agent belongs to a signed-in person. ${NO_SIGN_IN}` }));
    return view;
  }

  if (!ctx.viewer) {
    ctx.mount.replaceChildren(
      head(),
      empty({
        title: "Sign in to connect an agent",
        body:
          "An agent belongs to a person: it sits at your desk and is allowed in an office only while " +
          "your GitHub account can write to that repository. So Repofloor has to know who you are first.",
        action: {
          label: "Sign in with GitHub",
          href: signInPath(ctx.returnTo),
          external: true,
          hint: "Signing in grants nothing new. It lets Repofloor ask GitHub what you can already do.",
        },
      }),
    );
    return view;
  }

  /** Shown once, then gone with the page. */
  let minted: MintedAgentToken | null = null;
  /** Set by a mint, spent by the render that follows: the new token is where to look. */
  let announce = false;
  const wanted = new URLSearchParams(location.search).get("office") ?? "";

  const load = (): void => {
    ctx.mount.replaceChildren(head(), ...(minted ? [mintedPanel(minted)] : []), skeleton(3));
    void Promise.all([ctx.api.agentTokens(), ctx.api.offices()]).then(
      ([tokens, listing]) => {
        if (cancelled) return;
        ctx.mount.replaceChildren(
          head(),
          ...(minted ? [mintedPanel(minted)] : []),
          el("h2", { class: "section__title" }, "Connect an agent"),
          connectForm(listing.offices),
          el("h2", { class: "section__title" }, "Your tokens"),
          tokenList(tokens),
        );
        if (announce) {
          announce = false;
          ctx.mount.querySelector<HTMLElement>(".minted")?.focus();
        }
      },
      (err: unknown) => {
        if (cancelled) return;
        // 501: this server has no App identity, so it cannot check write access and
        // accepts no agents at all. Not an error the reader can retry away.
        if (err instanceof ApiError && err.status === 501) {
          ctx.mount.replaceChildren(
            head(),
            empty({
              title: "Agents are not switched on here",
              body:
                "This Repofloor server has no GitHub App identity configured, and without one it cannot " +
                "ask GitHub whether you may write to a repository. Whoever runs it has to set that up.",
            }),
          );
          return;
        }
        const node = failure(err, { returnTo: ctx.returnTo, signIn: ctx.signIn, what: "Your agent tokens" });
        onRetry(node, load);
        ctx.mount.replaceChildren(head(), node);
      },
    );
  };

  function connectForm(offices: OfficeSummary[]): HTMLElement {
    if (offices.length === 0) {
      return empty({
        title: "No office to put an agent in",
        body:
          "Repofloor can see no office your account has access to. An office appears with the first " +
          "push, pull request or CI run after the App is installed on a repository.",
        action: { label: "Install the App", href: "/auth/install", external: true },
      });
    }

    const sorted = [...offices].sort((a, b) => a.officeId.localeCompare(b.officeId));
    const office = el(
      "select",
      { class: "input", id: "agent-office", name: "office", required: true },
      ...sorted.map((o) => el("option", { value: o.officeId, selected: o.officeId === wanted }, o.officeId)),
    );
    const provider = el(
      "select",
      { class: "input", id: "agent-provider", name: "provider" },
      ...PROVIDERS.map((p) => el("option", { value: p.id }, p.hook ? p.label : `${p.label} (no hook yet)`)),
    );
    const name = el("input", {
      class: "input",
      id: "agent-name",
      name: "name",
      type: "text",
      autocomplete: "off",
      autocapitalize: "none",
      spellcheck: "false",
      maxlength: 32,
      placeholder: "claude-code",
      "aria-describedby": "agent-name-hint",
    });
    provider.addEventListener("change", () => name.setAttribute("placeholder", provider.value));

    const submit = el("button", { class: "button button--primary", type: "submit" }, "Mint a token");
    const problem = el("p", { class: "form__problem", role: "alert", hidden: true });
    const say = (text: string): void => {
      problem.textContent = text;
      problem.hidden = text === "";
    };

    const form = el(
      "form",
      { class: "form", novalidate: true },
      field("Repository", office, "agent-office", "The offices you can read are listed. Minting needs write access, which GitHub is asked about when you submit."),
      field("Agent", provider, "agent-provider"),
      field("Name", name, "agent-name", "Optional. Lower-case letters, digits and hyphens. Two agents with different names are two robots.", "agent-name-hint"),
      problem,
      el("div", { class: "form__actions" }, submit),
    );

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const chosenName = name.value.trim();
      if (chosenName && !AGENT_NAME.test(chosenName)) {
        say("Use lower-case letters, digits and hyphens for the name, starting with a letter or digit, at most 32.");
        name.focus();
        return;
      }
      say("");
      submit.disabled = true;
      submit.textContent = "Asking GitHub…";
      void ctx.api
        .mintAgentToken({ office: office.value, provider: provider.value, ...(chosenName ? { name: chosenName } : {}) })
        .then(
          (token) => {
            if (cancelled) return;
            minted = token;
            announce = true;
            load();
          },
          (err: unknown) => {
            if (cancelled) return;
            submit.disabled = false;
            submit.textContent = "Mint a token";
            say(mintFailureText(err));
          },
        );
    });
    return form;
  }

  function tokenList(tokens: AgentTokenSummary[]): HTMLElement {
    if (tokens.length === 0) {
      return el("p", { class: "tokens__empty" }, "No tokens yet. A token is what lets a hook on your machine move your robot.");
    }
    return el("ul", { class: "tokens" }, ...tokens.map(tokenRow));
  }

  function tokenRow(token: AgentTokenSummary): HTMLElement {
    const revoke = el("button", { class: "button button--quiet", type: "button" }, "Revoke");
    const problem = el("span", { class: "tokens__problem", role: "alert" });
    let armed = false;
    const disarm = (): void => {
      armed = false;
      revoke.textContent = "Revoke";
      revoke.classList.remove("button--danger");
    };
    // Two clicks, not a dialog: the first says what the second will do, and moving
    // away takes it back. A revoked token cannot be restored, only replaced.
    revoke.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        revoke.textContent = "Revoke for good?";
        revoke.classList.add("button--danger");
        return;
      }
      revoke.disabled = true;
      problem.textContent = "";
      void ctx.api.revokeAgentToken(token.id).then(
        () => {
          if (cancelled) return;
          if (minted?.id === token.id) minted = null;
          load();
        },
        () => {
          if (cancelled) return;
          revoke.disabled = false;
          disarm();
          problem.textContent = "Could not revoke. Try again.";
        },
      );
    });
    revoke.addEventListener("blur", disarm);

    return el(
      "li",
      { class: "tokens__row" },
      el(
        "div",
        { class: "tokens__what" },
        el("span", { class: "tokens__name" }, el("span", { "aria-hidden": "true" }, "\u{1F916} "), token.name),
        el("span", { class: "tag", text: token.provider }),
        el("a", { class: "tokens__office", href: officePagePath(token.officeId), text: token.officeId }),
      ),
      el("p", { class: "tokens__meta", text: `minted ${dateText(token.createdAt)} · expires ${dateText(token.expiresAt)}` }),
      el("div", { class: "tokens__actions" }, problem, revoke),
    );
  }

  load();
  return view;
}

function field(label: string, control: HTMLElement, id: string, hint?: string, hintId?: string): HTMLElement {
  return el(
    "div",
    { class: "field" },
    el("label", { class: "field__label", for: id, text: label }),
    control,
    hint ? el("p", { class: "field__hint", ...(hintId ? { id: hintId } : {}), text: hint }) : null,
  );
}

/** A button that copies, says so, and falls back to selecting when it cannot. */
function copyButton(label: string, text: string, source: HTMLElement): HTMLButtonElement {
  const button = el("button", { class: "button button--quiet", type: "button" }, label);
  button.addEventListener("click", () => {
    const done = (): void => {
      button.textContent = "Copied";
      setTimeout(() => (button.textContent = label), 2000);
    };
    const select = (): void => {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      button.textContent = "Selected — press copy";
    };
    if (navigator.clipboard) void navigator.clipboard.writeText(text).then(done, select);
    else select();
  });
  return button;
}

function mintedPanel(minted: MintedAgentToken): HTMLElement {
  const origin = location.origin;
  const provider = PROVIDERS.find((p) => p.id === minted.provider);
  const hook = provider?.hook === true ? HOOKS[minted.provider] : undefined;
  const token = el("code", { class: "code code--token", text: minted.token });

  const nodes: Array<Node | null> = [
    el("h2", { class: "minted__title" }, `Token for ${minted.name} in ${minted.officeId}`),
    el(
      "p",
      { class: "minted__warn" },
      "This is the only time the token is shown. Repofloor keeps a hash of it and cannot show it again; " +
        "if you lose it, revoke it below and mint another.",
    ),
    el("div", { class: "minted__row" }, token, copyButton("Copy token", minted.token, token)),
  ];

  if (hook) {
    const commands = installCommands(origin, minted.token, minted.provider);
    const block = el("pre", { class: "code code--block", text: commands });
    nodes.push(
      el("h3", { class: "minted__step" }, `Connect ${provider?.label ?? minted.provider}`),
      el("p", { class: "minted__body" }, hook.body),
      block,
      el("div", { class: "minted__row" }, copyButton("Copy commands", commands, block)),
      hook.after ? el("p", { class: "minted__body" }, hook.after) : null,
      hookAccepts(origin)
        ? null
        : el(
            "p",
            { class: "notice", role: "status" },
            "This page is served over plain http, and the hook refuses to send a token that way to anything but your own machine. Put the server behind https first.",
          ),
    );
  } else {
    nodes.push(
      el("h3", { class: "minted__step" }, "No ready-made hook yet"),
      el(
        "p",
        { class: "minted__body" },
        `There is no hook script for ${minted.provider} yet. Anything that can POST JSON can use this token: send `,
        el("code", { class: "code", text: `POST ${origin}/agent/events` }),
        " with ",
        el("code", { class: "code", text: "Authorization: Bearer <token>" }),
        ". The api's README has the body.",
      ),
    );
  }

  return el("section", { class: "minted", tabindex: -1, "aria-label": "New agent token" }, ...nodes.filter((n): n is Node => n !== null));
}
