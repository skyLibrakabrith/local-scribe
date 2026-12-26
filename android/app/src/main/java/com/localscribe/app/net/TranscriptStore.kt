package com.localscribe.app.net

/**
 * 文本流水线：按 sessionId -> segmentId -> seq 组织，支持乱序、去重、续录分段。
 * 查看端/控制端/录音端共用。
 */
class TranscriptStore {
    data class Segment(val segmentId: String, val fragments: List<TextFragment>)
    data class Session(val sessionId: String, val segments: List<Segment>)

    private val sessions = LinkedHashMap<String, LinkedHashMap<String, LinkedHashMap<Int, TextFragment>>>()

    var total: Int = 0
        private set
    var lastSeq: Int = 0
        private set

    fun reset() {
        sessions.clear()
        total = 0
        lastSeq = 0
    }

    /**
     * 插入/更新一个片段。同一 (sessionId, segmentId, seq) 会被后到的覆盖（临时->最终）。
     */
    fun upsert(f: TextFragment) {
        val seg = sessions.getOrPut(f.sessionId) { LinkedHashMap() }
            .getOrPut(f.segmentId) { LinkedHashMap() }
        val existed = seg.put(f.seq, f) != null
        if (!existed) total += 1
        lastSeq = maxOf(lastSeq, f.seq)
    }

    /** 按插入顺序返回分段视图；段内按 seq 升序 */
    fun view(): List<Session> = sessions.map { (sid, segs) ->
        Session(
            sessionId = sid,
            segments = segs.map { (gid, frags) ->
                Segment(gid, frags.values.sortedBy { it.seq })
            },
        )
    }

    /** 纯文本（用于复制） */
    fun plainText(): String = view().flatMap { s -> s.segments.flatMap { g -> g.fragments } }
        .joinToString("\n") { it.text }

    /** Markdown 导出（查看端/录音端共用） */
    fun toMarkdown(): String {
        val sb = StringBuilder()
        sb.append("# LocalScribe 转写文本\n\n")
        sb.append("- 导出时间：").append(java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date())).append("\n")
        sb.append("- 说明：音频仅存在于录音设备本地，本文件只包含识别后的文本。\n\n")
        for (s in view()) {
            sb.append("## 会话 `").append(s.sessionId).append("`\n\n")
            for (g in s.segments) {
                sb.append("### 片段 `").append(g.segmentId).append("`\n\n")
                for (f in g.fragments) {
                    val t = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date(f.timestamp))
                    sb.append("- `#").append(f.seq).append("` [").append(t).append("]")
                        .append(if (f.isFinal) " " else " (临时) ")
                        .append(f.text).append("\n")
                }
                sb.append("\n")
            }
        }
        return sb.toString()
    }

    fun toPlainText(): String {
        val sb = StringBuilder()
        sb.append("LocalScribe 转写文本\n")
        for (s in view()) {
            for (g in s.segments) {
                sb.append("\n--- segment ").append(g.segmentId).append(" (session ").append(s.sessionId).append(") ---\n")
                for (f in g.fragments) {
                    val t = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date(f.timestamp))
                    sb.append("[").append(t).append("] #").append(f.seq).append(if (f.isFinal) " " else " ~ ").append(f.text).append("\n")
                }
            }
        }
        return sb.toString()
    }
}
