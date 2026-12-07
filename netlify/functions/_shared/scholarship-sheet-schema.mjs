export const SCHOLARSHIP_SHEET_TITLE = "Scholarship Applications";

export function getScholarshipSpreadsheetId() {
  return String(process.env.GOOGLE_SCHOLARSHIP_SHEET_ID || "").trim();
}

export const SCHOLARSHIP_SHEET_HEADERS = [
  "Timestamp",
  "Record ID",
  "Student Full Name",
  "Student Mobile",
  "Email ID",
  "Father / Guardian Name",
  "Parent Mobile",
  "Residential Address",
  "District",
  "Class 10 Year of Passing",
  "Class 10 Board",
  "Class 10 Other Board",
  "Class 10 Total Marks",
  "Class 10 Maximum Marks",
  "Class 12 Year of Passing",
  "Class 12 Board",
  "Class 12 Other Board",
  "Class 12 Total Marks",
  "Class 12 Maximum Marks",
  "Preferred Course",
  "Class 12 Studying School",
  "Declaration Accepted",
];

export async function ensureScholarshipSheet(sheets, spreadsheetId, worksheetProperties = []) {
  let sheet = worksheetProperties.find((item) => item.title === SCHOLARSHIP_SHEET_TITLE);
  if (!sheet) {
    const created = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{
          addSheet: {
            properties: {
              title: SCHOLARSHIP_SHEET_TITLE,
              gridProperties: {
                rowCount: 1000,
                columnCount: SCHOLARSHIP_SHEET_HEADERS.length,
                frozenRowCount: 1,
              },
            },
          },
        }],
      },
    });
    sheet = created.data.replies?.[0]?.addSheet?.properties;
    if (!sheet?.sheetId) {
      const refreshed = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets.properties(sheetId,title,gridProperties)",
      });
      sheet = (refreshed.data.sheets || []).map((item) => item.properties).find((item) => item?.title === SCHOLARSHIP_SHEET_TITLE);
    }
  }
  if (!sheet?.sheetId) throw new Error(`Could not create the "${SCHOLARSHIP_SHEET_TITLE}" worksheet.`);

  const escapedTitle = `'${SCHOLARSHIP_SHEET_TITLE.replace(/'/g, "''")}'`;
  const lastColumn = String.fromCharCode(64 + SCHOLARSHIP_SHEET_HEADERS.length);
  const headerRange = `${escapedTitle}!A1:${lastColumn}1`;
  const headerResult = await sheets.spreadsheets.values.get({ spreadsheetId, range: headerRange });
  const currentHeaders = headerResult.data.values?.[0] || [];

  if (!currentHeaders.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: headerRange,
      valueInputOption: "RAW",
      requestBody: { values: [SCHOLARSHIP_SHEET_HEADERS] },
    });
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{
          repeatCell: {
            range: { sheetId: sheet.sheetId, startRowIndex: 0, endRowIndex: 1 },
            cell: {
              userEnteredFormat: {
                backgroundColor: { red: 0.05, green: 0.16, blue: 0.30 },
                textFormat: { foregroundColor: { red: 0.91, green: 0.84, blue: 0.53 }, bold: true },
              },
            },
            fields: "userEnteredFormat(backgroundColor,textFormat)",
          },
        }],
      },
    });
  } else if (SCHOLARSHIP_SHEET_HEADERS.some((header, index) => currentHeaders[index] !== header)) {
    throw new Error(`The "${SCHOLARSHIP_SHEET_TITLE}" worksheet has unexpected headers.`);
  }
  return sheet;
}
