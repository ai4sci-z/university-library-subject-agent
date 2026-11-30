const WORD_FAILURE_CODES = new Set([
  "max_attempts", "cancelled_by_user", "word_toolchain_changed",
  "word_internal_error", "word_processing_failed", "word_export_failed",
  "word_lease_lost", "word_toolchain_unavailable", "word_manifest_version_mismatch",
  "word_package_reopen_empty", "word_reopen_no_text", "word_render_page_count_invalid",
  "word_render_text_mismatch", "word_render_page_images_missing", "word_render_page_image_empty",
  "word_render_cjk_font_missing", "word_docx_conversion_empty", "word_pdf_conversion_empty",
  "word_numbering_range_exceeded", "word_block_limit_exceeded", "word_import_no_sections",
  "word_import_object_mismatch", "word_unsupported_format", "word_invalid_utf8", "word_invalid_text",
  "word_source_too_large", "word_encrypted_pdf", "word_damaged_pdf", "word_pdf_page_limit",
  "word_pdf_text_item_limit", "word_encrypted_docx", "word_damaged_docx", "word_archive_entry_limit",
  "word_archive_size_limit", "word_archive_compression_ratio", "word_archive_path_traversal",
  "word_macro_not_allowed", "word_unsafe_xml", "word_no_extractable_text", "word_invalid_filename",
  "word_invalid_mime", "word_mime_mismatch", "word_invalid_content", "word_path_traversal"
]);

export function safeWordFailureCode(value: string | null | undefined): string {
  return value && WORD_FAILURE_CODES.has(value) ? value : "word_internal_error";
}
