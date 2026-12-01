/** Only tools actually exported by this node's core tool catalog. */
export const COGNI_TOOL_IDS = [
	"core__goal_list",
	"core__goal_progress",
	"core__metric_list",
	"core__metric_read",
	"core__metric_history",
	"core__metric_compute",
	"core__knowledge_read",
	"core__knowledge_search",
	"core__repo_list",
	"core__repo_open",
	"core__repo_search",
	"core__work_item_query",
	"core__work_item_read",
	"core__get_current_time",
	"core__web_search",
] as const;
