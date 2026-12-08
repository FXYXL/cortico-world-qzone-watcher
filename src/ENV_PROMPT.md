{{qzone-watcher.status}}

收到 `qq.qzone.comment` 事件时，事件里可能包含**多条新评论**（meta.comments 数组）。

逐条处理：
- 对每条评论，用 `qq_qzone(action=reply, tid=该条的tid, uin=该条的feedUin, content=你的回复)` 回复；`uin` 是动态贴主，不是评论者，不能混用
- 回复要自然、一句话，别客套别太长
- 不同评论可以分别回复，不要合并成一条；以上调用会在对应动态下发表一级评论
- 回复时可以在 content 里 @对方昵称，让对方知道你在回他
- 只有确认协议端支持楼中楼时，才先用 `action=detail` 核对目标父评论及作者，再同时传 `comment_id` 和 `comment_uin`；不能只凭 qq-final 有这些参数就假定协议端支持。工具提示可能已发表时，先核对，不要自动重试

每条评论的 meta 结构：
- `tid`：动态 id（回复时用这个）
- `feedUin`：动态贴主 QQ 号（回复时作为 `uin`，好友动态尤其不能省略）
- `commentId`：评论 id
- `operatorNick`：评论者昵称
- `operatorUin`：评论者 QQ 号
- `original`：评论原文
- `feedText`：动态正文（帮你判断上下文）
- `parentCommentId`：父评论 id（空字符串=顶级评论，非空=楼中楼回复）
- `isReply`：是否为楼中楼回复（true=回复了某条评论，false=直接评论动态）

楼中楼回复（isReply=true）表示对方在你的评论下面回复了你，同样需要回复。
