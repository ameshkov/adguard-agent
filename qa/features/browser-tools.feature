@browser-tools
Feature: Browser tools and workspace boundaries
  The host starts Chromium and the AdGuard extension lazily, exposes the
  static Playwright tool set, and keeps browser file operations inside the
  mounted workspace.

Background:
  Given the QA stack is running
  And the QA workspace is empty
  And the QA fixture server is running at http://host.docker.internal:8099

@TC-BROWSER-1
Scenario: First tool list starts one session container
  Given no managed container exists for session "qa-browser"
  When I run the QA MCP helper for session "qa-browser" with `tools`
  Then the output contains `browser_navigate`, `browser_evaluate`, and `browser_take_screenshot`
  And the output contains all fifteen `adguard_*` tool names
  And the output does not contain `browser_run_code_unsafe` or any name starting with `webmcp_`
  And exactly one running managed container exists for session "qa-browser"

@TC-BROWSER-2
Scenario: Hidden and unsupported tools are rejected
  Given a fresh temporary session
  When I call `browser_run_code_unsafe` with `{"code":"1 + 1"}`
  Then the result is an error with `isError: true`
  When I call `webmcp_manual_probe` with `{}`
  Then the result is an error with `isError: true`
  When I navigate to `http://host.docker.internal:8099/index.html`
  And I call `browser_evaluate` with `{"function":"() => document.querySelector('#fixture-heading').textContent","format":"json"}`
  Then the evaluation returns `AdGuard Agent QA Fixture`

@TC-BROWSER-3
Scenario: Navigation, evaluation, and screenshots use the workspace
  Given a fresh temporary session
  When I navigate to `http://host.docker.internal:8099/index.html`
  And I call `browser_evaluate` with `{"function":"() => document.querySelector('#fixture-heading').textContent","format":"json"}`
  Then the evaluation returns `AdGuard Agent QA Fixture`
  When I call `browser_take_screenshot` with `{"filename":"qa-browser.png","type":"png"}`
  Then `qa-browser.png` exists in the QA workspace and is not empty
  When I call `browser_take_screenshot` with `{"type":"png"}`
  Then a PNG file exists in `.adguard-agent-mcp` inside the QA workspace and is not empty

@TC-BROWSER-4
Scenario: File upload reads only from the mounted workspace
  Given a fresh temporary session
  And the QA workspace contains `upload.txt`
  When I navigate to `http://host.docker.internal:8099/upload.html`
  And I click the file input at `#file-input`
  And I call `browser_file_upload` with `{"paths":["/work/upload.txt"]}`
  And I evaluate `() => document.documentElement.dataset.uploadedFile`
  Then the evaluation returns `upload.txt`
  When I click the file input again
  And I call `browser_file_upload` with `{"paths":["/etc/hostname"]}`
  Then the result is an error
  When I cancel the file chooser with `browser_file_upload` and empty arguments
  And I evaluate `() => document.documentElement.dataset.uploadedFile`
  Then the evaluation still returns `upload.txt`

@TC-BROWSER-5
Scenario: Navigating to a file URL outside the workspace fails
  Given a fresh temporary session
  When I call `browser_navigate` with `{"url":"file:///etc/hostname"}`
  Then the result is an error and the page does not show host file contents
