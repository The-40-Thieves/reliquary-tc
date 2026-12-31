---
type: Fixed
---
- **Approving a sign-in grants only the scopes its page showed.** The approval applied the account's allowed scopes as they were at that moment to everything the client had asked for, so a bound widened or cleared while the page was open also granted scopes the page had left out. The form now names the scopes it listed, and approving grants those that the account still allows. When the account now allows only requested scopes that the page did not list, or when the form names none (a page opened before the update), the page is shown again and nothing is granted. When it allows none of the requested scopes, the client gets `access_denied`, as before.
