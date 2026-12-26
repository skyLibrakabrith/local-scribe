package com.localscribe.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val Bg = Color(0xFF0F1115)
val Panel = Color(0xFF171A21)
val Panel2 = Color(0xFF1E222B)
val Accent = Color(0xFF4C8DFF)
val GreenOk = Color(0xFF35C759)
val Amber = Color(0xFFFFB020)
val RedErr = Color(0xFFFF4D4F)

private val colors = darkColorScheme(
    primary = Accent,
    onPrimary = Color.White,
    background = Bg,
    onBackground = Color(0xFFE6E9EF),
    surface = Panel,
    onSurface = Color(0xFFE6E9EF),
    surfaceVariant = Panel2,
    onSurfaceVariant = Color(0xFF8B93A7),
    error = RedErr,
)

@Composable
fun LocalScribeTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors, content = content)
}
