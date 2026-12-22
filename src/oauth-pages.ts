// Consent and error pages for the OAuth flow. Pure string rendering, no
// library imports: every value here may come from the connecting client, so
// everything goes through escapeHtml before it reaches the markup
// (plans/oauth-mcp.md, step 3).

import { IMPLIES_READ, type ResourceScope } from "./scopes";

export interface ClientFacts {
  clientName: string;
  clientDomain?: string;
  redirectUri: string;
  redirectHost: string;
  redirectIsLoopback: boolean;
}

export interface ScopeChoice {
  scope: ResourceScope;
  label: string;
  detail: string;
  checked: boolean;
  implies?: ResourceScope;
}

const SCOPE_COPY: Record<ResourceScope, { label: string; detail: string }> = {
  "mail:read": {
    label: "Read mail",
    detail:
      "List folders, search and read messages, and download allowed attachments. Sending, " +
      "drafts and moving messages are not included.",
  },
  "mail:modify": {
    label: "Organize mail and save drafts",
    detail:
      "Mark messages read, archive them, move them back into the inbox, and save drafts. " +
      "Nothing is sent and nothing goes to the trash.",
  },
  "mail:trash": {
    label: "Move mail to the trash",
    detail:
      "Move one message at a time into iCloud's trash, where it stays recoverable for about " +
      "30 days. Nothing is deleted permanently.",
  },
  "mail:send": {
    label: "Send mail",
    detail:
      "Send messages, replies and forwards from this address immediately, within the daily " +
      "limits. Sent mail cannot be recalled.",
  },
  "calendar:read": {
    label: "Read calendars and events",
    detail: "List calendars and read events and their details.",
  },
  "calendar:write": {
    label: "Create and update events",
    detail: "Add events and change existing ones. Deleting is not included.",
  },
  "contacts:read": {
    label: "Search contacts",
    detail:
      "Look up contacts by name, email or company and read their names, email addresses, phone " +
      "numbers and company. Notes, addresses and birthdays are never shared; contacts cannot be changed.",
  },
  "calendar:delete": {
    label: "Delete events",
    detail:
      "Delete one-off events. Deletion is immediate and there is no trash; recurring and " +
      "scheduling events stay read-only.",
  },
};

/**
 * What the consent page offers. The deployment's enabled scopes are the only
 * choices; the client's request preselects them. When the client asked for
 * nothing this deployment offers, the read scopes are preselected so an empty
 * approval is not the default.
 */
export function scopeChoices(
  enabled: readonly ResourceScope[],
  requested: readonly string[],
): ScopeChoice[] {
  const requestedSet = new Set(requested);
  const anyRequested = enabled.some((scope) => requestedSet.has(scope));
  return enabled.map((scope) => {
    const implies = enabled.find(read => IMPLIES_READ[read]?.includes(scope));
    const disclosure = implies === "mail:read"
      ? " This also lets the app search and read messages and download allowed attachments."
      : implies === "calendar:read" ? " This also lets the app read calendars and events." : "";
    return {
      scope, implies,
      label: SCOPE_COPY[scope].label,
      detail: SCOPE_COPY[scope].detail + disclosure,
      checked: anyRequested ? requestedSet.has(scope) : scope.endsWith(":read"),
    };
  });
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function htmlHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    // No form-action: Chrome applies it to the post-submit redirect, which
    // goes to the client's redirect URI (OpenAI, Anthropic), not to us.
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  };
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; margin: 0; display: flex;
         min-height: 100vh; align-items: center; justify-content: center;
         background: #f5f5f7; color: #1d1d1f; }
  main { background: #fff; border-radius: 12px; padding: 2rem; max-width: 32rem;
         box-shadow: 0 1px 4px rgba(0,0,0,.12); }
  h1 { font-size: 1.25rem; margin: 0 0 1rem; }
  p { line-height: 1.5; }
  .fact { margin: .25rem 0; }
  .warn { background: #fff4e5; border-radius: 8px; padding: .75rem 1rem; }
  .error { background: #fdecea; border-radius: 8px; padding: .75rem 1rem; font-weight: 600; }
  form { margin-top: 1.5rem; display: grid; gap: .75rem; }
  fieldset { border: 0; padding: 0; margin: 1.5rem 0 0; display: grid; gap: .75rem; }
  legend { font-weight: 600; padding: 0; margin-bottom: .25rem; }
  label { font-weight: 600; }
  label.scope { display: flex; gap: .5rem; font-weight: 400; }
  label.scope input { margin-top: .25rem; }
  label.scope span { line-height: 1.4; }
  label.scope[data-included] { display: none; }
  ${Object.keys(IMPLIES_READ).map(read => `
  fieldset:has([data-implies="${read}"] input:checked) [data-explicit="${read}"] { display: none; }
  fieldset:has([data-implies="${read}"] input:checked) label[data-included="${read}"] { display: flex; }
  `).join("")}
  input[type=password] { font: inherit; padding: .5rem .75rem; border: 1px solid #999;
                         border-radius: 8px; }
  .buttons { display: flex; gap: .75rem; }
  button { font: inherit; padding: .5rem 1rem; border-radius: 8px; border: 1px solid #999;
           background: #fff; cursor: pointer; }
  button.primary { background: #0071e3; border-color: #0071e3; color: #fff; }
  @media (prefers-color-scheme: dark) {
    body { background: #1d1d1f; color: #f5f5f7; }
    main { background: #2c2c2e; }
    .warn { background: #3a2f1d; }
    .error { background: #3a1f1d; }
    input[type=password], button { background: #2c2c2e; color: inherit; }
    button.primary { background: #0a84ff; border-color: #0a84ff; color: #fff; }
  }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

function clientFactsHtml(client: ClientFacts): string {
  const name = client.clientDomain
    ? `<strong>${escapeHtml(client.clientName)}</strong> (${escapeHtml(client.clientDomain)})`
    : `<strong>${escapeHtml(client.clientName)}</strong>`;
  const lines = [
    `<p class="fact">Connecting app: ${name}</p>`,
    `<p class="fact">Redirects to: ${escapeHtml(client.redirectHost)} <span class="fact">(${escapeHtml(client.redirectUri)})</span></p>`,
  ];
  if (client.redirectIsLoopback) {
    lines.push(
      `<p class="warn">The sign-in completes in a local app on this computer. Any local process could be listening on that address, whatever the app claims to be.</p>`,
    );
  }
  return lines.join("\n");
}

export function tokenEntryPage(options: { client: ClientFacts; authQuery: string; error?: string }): string {
  const { client, authQuery, error } = options;
  const errorHtml = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";
  return page(
    "Connect iCloud Mail",
    `<h1>Connect iCloud Mail</h1>
${clientFactsHtml(client)}
<p>Signing in lets this app use the mailbox folders this proxy exposes. On the next page you choose what it may do: read mail, organize it and save drafts, move it to the trash, send from this address, and use calendars when they are enabled.</p>
${errorHtml}
<form method="post" action="/authorize">
<input type="hidden" name="authQuery" value="${escapeHtml(authQuery)}">
<label for="token">API token</label>
<input type="password" id="token" name="token" autocomplete="off" spellcheck="false" required>
<button type="submit" class="primary">Continue</button>
</form>`,
  );
}

// The consent form carries the grant epoch of the API token that was
// verified at sign-in (see oauth-authorize.ts): the consent handler refuses
// to mint a grant when the token has rotated since. The scope checkboxes are
// the grant: only values the deployment offers are rendered, and the handler
// validates them again before approveConsent.
export function consentPage(options: {
  client: ClientFacts;
  handle: string;
  epoch: string;
  scopes: readonly ScopeChoice[];
}): string {
  const { client, handle, epoch, scopes } = options;
  // Keep the owner's independent read choice intact when a write is toggled.
  // The disabled indicator never submits a scope on behalf of the owner.
  const choices = scopes.map(choice => {
    const scope = escapeHtml(choice.scope);
    const label = `<strong>${escapeHtml(choice.label)} (${scope})</strong>`;
    const dependency = choice.implies ? ` data-implies="${escapeHtml(choice.implies)}"` : "";
    const explicit = `<label class="scope" data-explicit="${scope}"${dependency}>` +
      `<input type="checkbox" name="scope" value="${scope}"${choice.checked ? " checked" : ""}>` +
      `<span>${label}<br>${escapeHtml(choice.detail)}</span></label>`;
    if (!IMPLIES_READ[choice.scope]) return explicit;
    return explicit + `<label class="scope" data-included="${scope}"><input type="checkbox" checked disabled>` +
      `<span>${label}<br>Included with your selected permissions. Clear the related write permissions to change this choice.</span></label>`;
  }).join("\n");
  return page(
    "Approve access",
    `<h1>Approve access</h1>
${clientFactsHtml(client)}
<form method="post" action="/authorize/consent">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<input type="hidden" name="epoch" value="${escapeHtml(epoch)}">
<fieldset>
<legend>This app will be able to:</legend>
${choices}
</fieldset>
<div class="buttons">
<button type="submit" name="action" value="approve" class="primary">Approve</button>
<button type="submit" name="action" value="deny">Deny</button>
</div>
</form>`,
  );
}

export function errorPage(message: string, status: number): string {
  return page(
    `Error ${status}`,
    `<h1>Error ${status}</h1>
<p class="error" role="alert">${escapeHtml(message)}</p>`,
  );
}
