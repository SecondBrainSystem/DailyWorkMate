/**
 * Restored terminal lines and ConPTY.
 *
 * ConPTY draws a new shell from an empty screen with absolute cursor positions (PSReadLine redraws the input line
 * with `CSI 1;<col>H`, row 1). Lines the terminal host shows from before (restored or reopened terminals) must
 * therefore never stay on the live screen: input would be drawn over them, at the top, while the prompt sits below.
 * After those lines, the host moves the whole screen into the scrollback and the cursor home, so the new shell starts
 * on an empty screen and the old lines stay one scroll up.
 *
 * Erasing the screen keeps its lines only while `scrollOnEraseInDisplay` is set, which the Terminal panel turns on
 * for exactly this move through a private OSC (`1` before, `0` after). A viewer without the handler just erases
 * the screen, which still keeps ConPTY's positions right.
 */
export const RESTORED_SCREEN_OSC = 7739

export const SCREEN_TO_SCROLLBACK = `\x1b]${RESTORED_SCREEN_OSC};1\x07\x1b[2J\x1b[H\x1b]${RESTORED_SCREEN_OSC};0\x07`
