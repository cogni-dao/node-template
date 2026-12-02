/** Only tools actually exported by this node's core tool catalog. No core__repo_*: they read the deployed image, which has no git checkout (bug.0096); coding runs use the sandbox checkout. */
export const COGNI_TOOL_IDS = [
	"core__goal_list",
	"core__goal_progress",
	"core__metric_list",
	"core__metric_read",
	"core__metric_history",
	"core__metric_compute",
	"core__knowledge_read",
	"core__knowledge_search",
	"core__work_item_query",
	"core__work_item_read",
	"core__get_current_time",
] as const;
