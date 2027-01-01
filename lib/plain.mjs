// Control characters could move the cursor, change the title, or hide a line. Tabs and lines stay.
export const plain = text => String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ".");
