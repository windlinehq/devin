export const OBSERVED_NATIVE_TOOLS = [
  "add_workspace_directory",
  "edit",
  "exec",
  "find_file_by_name",
  "get_output",
  "grep",
  "kill_shell",
  "mcp_call_tool",
  "mcp_list_servers",
  "mcp_list_tools",
  "mcp_read_resource",
  "notebook_edit",
  "notebook_read",
  "read",
  "read_page_content",
  "read_subagent",
  "request_scope",
  "run_subagent",
  "skill",
  "todo_write",
  "web_search",
  "webfetch",
  "write",
  "write_to_process",
] as const;

// These were still in session_window_tools.sent on Devin 3000.17.20 even
// when named in disabled_tools. The MCP dispatch tools carry Windline calls.
export const retainedTools = new Set([
  "mcp_call_tool", "mcp_list_servers", "mcp_list_tools", "mcp_read_resource", "read_page_content", "skill",
]);

export const minimalExclusions = [
  ...OBSERVED_NATIVE_TOOLS.filter(name => !retainedTools.has(name)),
  "apply_patch", "close_cloud_setup", "exit_plan_mode", "glob", "scripted_tools", "shell_command",
  "sidekick", "update_goal", "update_plan", "view_image", "write_plan",
];
