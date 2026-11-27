# Egyptian Ministry curriculum repository

The local Ministry catalog is stored under `catalogs/<academic-year>.json`.
Refresh it from the official Ministry catalog with:

`npm run curriculum:sync -- 2026-2027`

The catalog records the Ministry-listed grade, term, subject, resource format,
official catalog page, and resource URL. It does not contain textbook PDFs; the
linked files remain hosted by the Ministry.

PDFs uploaded with documented permission can be stored locally using:

`<academic-year>/<stage>/<grade>/<term>/<subject>/version_<version>/textbook.pdf`

For example: `2026-2027/preparatory/grade_1/term_1/arabic/version_1/textbook.pdf`.
The matching database record tracks the title, academic year, grade, term, subject,
source, upload date, version, extracted text, and verification status. Uploaded
PDFs remain private and unavailable to students and AI until an administrator
verifies their source and metadata. Textbook PDFs are ignored by Git.
