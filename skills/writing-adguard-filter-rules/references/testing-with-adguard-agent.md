# Testing rules with adguard-agent

How to verify candidate rules with the adguard-agent MCP server: preflight,
inspection, applying and removing user rules, handling errors, and cleanup.

## Preflight

1. Verify the adguard-agent MCP server is connected by requesting the AdGuard
   extension status. Confirm the extension is ready and protection is enabled.
   If the server reports a prerequisite error, stop and follow the prerequisite
   step in `SKILL.md`.
2. List the enabled filters and read the existing AdGuard user rules before
   changing anything.
3. If no browser session is open, the first page navigation starts or attaches
   to one. Never assume a fresh session unless the user created one; check
   existing user rules and filters first.
4. Remember that rule changes persist in the extension state. Test rules must be
   removed after verification.

## Inspect before adding a rule

- Open the target URL in the session browser, then inspect the network requests
  to list requests and find ad, tracker, or detector URLs.
- Snapshot the page and evaluate JavaScript in it to inspect the DOM, selectors,
  computed styles, scroll state, and page flags. Take a screenshot when visual
  state matters.
- Read the browser console messages for script errors and injected warnings.
- Resize the browser viewport to test the mobile view when the problem affects
  mobile.
- Record the baseline symptom and evidence before adding the rule.

## Add, verify, refine

1. Add the candidate rule to AdGuard user rules through the MCP server. Each
   rule must be a single line without CR or LF, at most 8192 characters, and at
   most 200 rules per call. Confirm the server reports the rule as added,
   persisted, and applied.
2. Reload or navigate to the page again (some rules apply after navigation or
   reload). Verify the original symptom is gone with the same browser check you
   used for the baseline.
3. Verify no breakage: test content, login, forms, video, links, and console
   errors as applicable. For cookie, popup, and mobile banner rules, reload and
   confirm the overlay does not return, consent state persists, and required
   embedded widgets still load. Test another page type and mobile view when
   relevant.
4. Explicitly test layout and scrolling after hiding banners, toplines, sticky
   bars, or overlays: check for blank reserved space, leftover margins or
   offsets, shifted or covered content, and sticky elements overlapping the
   page; test scrolling and confirm every scroll lock is released. Check both
   desktop and mobile viewport when the rule affects a banner or topline.
5. Refine the rule if needed: remove the exact rule from AdGuard user rules, add
   the revised rule, and repeat verification. Do not stack multiple candidate
   rules without knowing which one works.
6. Remove every test rule from AdGuard user rules and read the user rules again
   to confirm your rules are gone. Leave pre-existing user rules untouched. Do
   not reset the whole extension unless the user explicitly asks; it wipes all
   extension state.

## Errors and limits

- Adding or removing user rules rejects empty rules, multi-line strings, CR or
  LF, entries over 8192 characters, and more than 200 rules per call. Fix the
  input before retrying.
- Replacing the full user rules text is limited to 1,000,000 characters and
  20,000 lines. Use it only when intentionally replacing the complete rule set;
  appending rules is safer for candidate testing.
- If a rule mutation returns an unknown outcome, read the current user rules to
  reconcile state before retrying. Never blindly replay a mutation.
- If Docker or the worker image is unavailable, tell the user to start Docker
  and run `npx -y adguard-agent prepare`.
- If the browser or rule behaves differently from expected, check the extension
  version, enabled filters, and compatibility table before changing the rule.
- A rule verified in the Browser Extension only proves extension behavior; check
  the compatibility table or test in the target product before claiming support
  in apps, Safari, or mobile.
- HTML filtering rules do not work in the Chrome extension used by adguard-agent
  at all, so they cannot be tested with adguard-agent; report that limitation
  and test in a supported product when possible. Scriptlets do not work in iOS
  Safari without advanced protection enabled.

## Verify the test is clean

- The current user rules show only the original rules (or the intended final
  rules).
- Baseline and after states were both observed in the browser, not inferred.
- Other pages, mobile view, and page functionality still work as applicable.

## Clean up the session and images when the user agrees

After reporting the rules, tell the user that the adguard-agent browser session
container and Docker images may still exist and ask whether to clean them up.
Only after the user agrees:

- Close the browser session with `browser_close` through MCP, or with CLI
  `close`/`close-all` for the same workspace. Remove any persistent profile
  volume used for testing with `delete-data` after the container is closed.
- Remove Docker images built or used for testing, including
  `adguard-agent-browser:latest` and any custom `--image` reference, with
  `docker image rm <ref>`.
- Check that cleanup is complete. Each command below must produce no output:

  ```bash
  docker ps -a --filter label=adguard-agent.managed=true --format '{{.Names}}\t{{.Status}}'
  docker volume ls --filter name=adguard-agent- --format '{{.Name}}'
  docker images --filter reference='adguard-agent*' --format '{{.Repository}}:{{.Tag}}'
  ```

If anything is listed, remove it and repeat the checks. Do not remove unrelated
containers, volumes, or images. If the user declines cleanup, report what remains
without deleting it.
