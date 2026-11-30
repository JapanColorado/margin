package dev.russell.crucible.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.colorResource
import dev.russell.crucible.R

/**
 * The native screens (setup, "cannot reach", upload) in the web theme's colours. The colours
 * themselves live only in res/values(-night)/colors.xml; retheme there.
 */
@Composable
fun CrucibleTheme(content: @Composable () -> Unit) {
    val bg = colorResource(R.color.bg)
    val ink = colorResource(R.color.ink)
    val muted = colorResource(R.color.muted)
    val accent = colorResource(R.color.accent)
    val onAccent = colorResource(R.color.on_accent)
    val field = colorResource(R.color.field)
    val error = colorResource(R.color.error)
    val base = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()
    val scheme = base.copy(
        primary = accent, onPrimary = onAccent,
        secondary = accent, onSecondary = onAccent,
        background = bg, onBackground = ink,
        surface = bg, onSurface = ink, onSurfaceVariant = muted,
        surfaceContainerHigh = field, surfaceContainerHighest = field, surfaceContainer = field,
        outline = muted, error = error,
    )
    MaterialTheme(colorScheme = scheme, content = content)
}
