# function-parse-sitemap
A google cloud function for accepting a URL and parsing a sitemap

Written more for the purposes of learning than anything else, may still be useful. Uses non-native module 'sax'

Only public http and https hosts are fetched. Redirects are not followed, and nested sitemaps are fetched only from the requested host.
