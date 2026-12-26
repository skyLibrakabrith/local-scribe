package com.localscribe.app.net

/**
 * 中继地址规范化与校验。
 *
 * 支持的输入形态：
 *   100.x.x.x:8787          -> ws://100.x.x.x:8787
 *   http://100.x.x.x:8787   -> ws://100.x.x.x:8787
 *   https://host/path       -> wss://host/path
 *   ws://... / wss://...    -> 保留原样（ws 默认补 8787，wss 默认 443）
 *   host                    -> ws://host:8787
 *   tsync://connect?...     -> 由 [ConnectQr] 处理，不在此处
 */
object RelayAddress {

    const val DEFAULT_WS_PORT = 8787

    /** Tailscale CGNAT 网段 100.64.0.0/10 */
    fun isTailscaleIp(host: String): Boolean {
        val m = Regex("""^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$""").find(host) ?: return false
        val second = m.groupValues[1].toIntOrNull() ?: return false
        val third = m.groupValues[2].toIntOrNull() ?: return false
        val fourth = m.groupValues[3].toIntOrNull() ?: return false
        if (third > 255 || fourth > 255) return false
        return second in 64..127
    }

    fun isLoopback(host: String): Boolean =
        host == "localhost" || host == "127.0.0.1" || host == "::1"

    /** 明文连接只允许 Tailscale 网段与回环 */
    fun isCleartextAllowed(host: String): Boolean = isTailscaleIp(host) || isLoopback(host)

    /**
     * @return Pair(规范化后的 URL, 错误信息)。二者必有一个为 null。
     */
    fun normalizeOrError(raw: String): Pair<String?, String?> {
        var s = raw.trim()
        if (s.isEmpty()) return null to "地址不能为空"
        if (s.startsWith("tsync://")) return null to "这是连接二维码内容，请用「扫码」或「粘贴连接串」解析"

        var scheme: String
        var rest: String
        val idx = s.indexOf("://")
        if (idx >= 0) {
            scheme = s.substring(0, idx).lowercase()
            rest = s.substring(idx + 3)
            when (scheme) {
                "http" -> scheme = "ws"
                "https" -> scheme = "wss"
                "ws", "wss" -> { /* 保留 */ }
                else -> return null to "不支持的协议：$scheme（支持 ws/wss/http/https）"
            }
        } else {
            scheme = "ws"
            rest = s
        }
        if (rest.isEmpty()) return null to "缺少主机地址"

        // 拆出 path（保留，供 tailscale serve 的子路径部署）
        var path = ""
        val slash = rest.indexOf('/')
        if (slash >= 0) {
            path = rest.substring(slash)
            rest = rest.substring(0, slash)
        }

        if (rest.startsWith("[")) {
            return null to "暂不支持 IPv6 字面量，请使用 100.x.x.x 或 MagicDNS 名称"
        }

        var host: String
        var port: Int? = null
        val colon = rest.lastIndexOf(':')
        if (colon >= 0) {
            host = rest.substring(0, colon)
            port = rest.substring(colon + 1).toIntOrNull()
                ?: return null to "端口不合法：${rest.substring(colon + 1)}"
            if (port !in 1..65535) return null to "端口超出范围：$port"
        } else {
            host = rest
        }
        if (host.isEmpty()) return null to "缺少主机地址"
        if (host.any { it.isWhitespace() }) return null to "主机地址不能包含空格"

        if (scheme == "ws" && !isCleartextAllowed(host)) {
            return null to ("安全策略：$host 不在 Tailscale 网段(100.64.0.0/10)或本机，"
                + "明文 ws:// 仅允许 Tailscale 内使用；请改用 wss://（tailscale serve）")
        }

        val explicitPort = port
        val finalPort = explicitPort ?: if (scheme == "wss") 443 else DEFAULT_WS_PORT
        val hostPart = if (explicitPort == null && scheme == "wss") host else "$host:$finalPort"
        return "$scheme://$hostPart$path" to null
    }

    fun normalize(raw: String): String? = normalizeOrError(raw).first

    /** 拼出 /ws 端点：ws(s)://host:port[/path]/ws?room=..&role=..&token=.. */
    fun wsEndpoint(base: String, roomId: String, role: String, token: String? = null): String {
        val norm = normalize(base) ?: base
        val root = norm.trimEnd('/')
        val sb = StringBuilder()
        sb.append("/ws?room=").append(urlEnc(roomId)).append("&role=").append(urlEnc(role))
        if (!token.isNullOrBlank()) sb.append("&token=").append(urlEnc(token))
        return root + sb
    }

    /** 同源的 HTTP 基地址（用于 /api/health 等 REST 调用） */
    fun httpBase(base: String): String {
        val norm = normalize(base) ?: base
        return norm.replaceFirst("ws://", "http://").replaceFirst("wss://", "https://").trimEnd('/')
    }

    /** 显示用：把 ws:// 去掉协议方便阅读 */
    fun displayHost(base: String): String =
        normalize(base)?.substringAfter("://")?.substringBefore('/') ?: base

    private fun urlEnc(v: String): String =
        java.net.URLEncoder.encode(v, "UTF-8").replace("+", "%20")
}
