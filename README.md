# Charts website

The charts page as a public website. Each visitor signs in with Google and the page reads and writes
**their own** sheet straight from the browser. There is no server, and you never see anyone's data.

- `index.html`: built from the React app in `../charts-app` by `./build.sh`. Rebuild after every change there.
- `charts/`: sends old links from `/charts/` (where the site used to be) to the same pages at the root.
- `sheets.js`: sign-in, the sheet picker, a new-sheet template, and reading and writing the sheet's cells.
  What the cells mean is in `../charts-app/src/lib/sheetRules.ts`, which `index.html` carries and Code.gs shares.
  If you change the sheet layout there, change the template here too.
- `config.js`: three public values from your Google Cloud project (below).

The site asks only for the `drive.file` permission. It can open just the sheets a visitor picks or
creates on this site, so Google doesn't require a security review.

## One-time setup in Google Cloud (about 15 minutes)

1. Go to console.cloud.google.com and create a project, for example "Charts".
2. **APIs & Services → Library**: enable **Google Sheets API**, **Google Drive API** and **Google Picker API**.
3. **Google Auth Platform → Branding**: app name "Charts", your support email, then **Audience → External**.
   Under **Data access**, add the scope `https://www.googleapis.com/auth/drive.file`.
   Then **Audience → Publish app**. While it's in "Testing", only people you add as test users can sign in.
4. **Clients → Create client → Web application**. Under **Authorized JavaScript origins**, add your site's
   address (for example `https://yourname.github.io`). Copy the **Client ID** into `config.js`.
5. **APIs & Services → Credentials → Create credentials → API key**. Restrict it to **Websites** with
   your site's address, and to the **Google Picker API**. Copy it into `config.js` as `apiKey`.
6. The **project number** on the project dashboard goes into `config.js` as `appId`.

## Hosting (free)

Any static host works. With GitHub Pages: make a repository, upload `index.html`, `sheets.js` and
`config.js`, then **Settings → Pages → Deploy from branch**. The address it gives you is the one to list
in steps 4 and 5.

## How a visitor uses it

1. Opens the site and presses **Continue with Google**.
2. Presses **Create a new sheet**. It lands in their Drive as "Charts tracker", with 5 years of months
   and their first fund. Or they pick a sheet they made here before.
3. Fills in months with the pencil buttons, just like your page. The sheet button at the top switches
   sheets or signs out.

Google keeps a visitor signed in for an hour at a time. After that, the page asks them to press
**Continue with Google** again.
