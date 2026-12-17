# Reads a workflow run attempt's jobs (GET /repos/{repo}/actions/runs/{id}/attempts/{n}/jobs) and prints
# {unstarted, others}: the jobs GitHub cancelled because it never gave them a runner (no runner and no step after
# waiting at least 14 minutes; GitHub gives up after about 15), and every other job that did not pass.
def waited: (.completed_at | fromdateiso8601) - (.started_at | fromdateiso8601);
def unstarted: .conclusion == "cancelled" and (.runner_id // 0) == 0 and (.steps | length) == 0 and waited >= 840;
[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped")]
| { unstarted: [.[] | select(unstarted) | .name], others: [.[] | select(unstarted | not) | .name] }
