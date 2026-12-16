# Changelog

## v1.0.0 - Reborn
### Added
- Dynamic tab management with no fixed tab limit.
- Drag-and-drop reordering for bookmarks, separators and tabs.
- Custom bookmark background colors with presets and automatic text contrast.
- Named nad unnamed bookmark separators.
- Adjustable panel width (120 - 300px).
- Confirmation dialogs for bookmark, separator and tab deletion.

### Optimized
- Refactored panel positioning, docking and resizing behavior.
- Improved cross-tab synchronization for bookmarks and panel settings.
- Improved scrolling behavior and restored scroll position when closing settings.
- Redesigned dialog interactions.
- Improved the visibility of shortcut status indicators.
- Refined interface wording and icons.
- Reduced redundant rendering and simplified internal implementation.
- Improved storage validation and error handling.
- Improved conflict detection to prevent accidental data overwrites across browser tabs.

### Changed
- Simplified the default bookmark layout for new installations.
- Standardized mouse shortcut identifiers and display labels.

### Breaking Changes
- Reset the version number to v1.0.0 for the first independent release.
- Introduced a new storage format for bookmarks and panel settings.
- Removed support for legacy data migration.
- Existing data from v7.x remains untouched.

---

# Legacy Changelog
<details>
<summary>View legacy releases (v7.x)</summary>

## v7.1.12
- Add interface settings to hide the left and right game toolbars.
- Add custom panel titles and switch default text to Traditional Chinese.
- Rename the script to GBFBookmark with Bookmark as the default panel title.

## v7.1.11
- Suppress original actions for mapped keys and mouse buttons outside inputs and the panel.
- Add custom tab names and prevent duplicate shortcut bindings.
- Improve error messages and show shortcut enable status.
- Restore unfocused hover and preserve auto-hide timers across navigation.

## v7.1.10
- Add a pin button to lock panel position.
- Preserve panel state across navigation and fix auto-hide when unfocused.

## v7.1.9
- Fix panel sizing, docking and dragging issues.
- Improve storage and shortcut handling.

## v7.1.8
- Fixed CSS selector leakage so the GBF page list layout is no longer affected.

## v7.1.7
- Cleaned up mouse button naming while keeping bookmark bindings.

## v7.1.6
- Rolled back the mouse-position click mapping feature.
- Expanded mouse button labels to ten entries.

## v7.1.5
- Added stronger simulated click dispatch for testing.

## v7.1.4
- Added Bilibili matching for click testing.

</details>