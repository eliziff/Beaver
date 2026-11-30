#include "llama.h"
#include "mtmd.h"
#include "mtmd-helper.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

static const char * kRegions[15] = {
    "text", "provision", "list_item", "title", "heading", "quote", "note",
    "note_quote", "table", "contents", "headnote", "marginal_note",
    "furniture", "page_label", "line_label",
};

static inline float gelu_exact(float x) {
    return 0.5f * x * (1.0f + std::erff(x * 0.70710678118654752440f));
}

static inline float sigmoid_f(float x) {
    return x >= 0.0f ? (1.0f / (1.0f + std::exp(-x))) : (std::exp(x) / (1.0f + std::exp(x)));
}

static inline float softplus_f(float x) {
    return x > 20.0f ? x : std::log1pf(std::exp(x));
}

static void layernorm_rows(const float * x, const float * w, const float * b, float * out, int rows, int dim, float eps = 1e-5f) {
    for (int r = 0; r < rows; ++r) {
        const float * xr = x + (size_t)r * dim;
        float * yr = out + (size_t)r * dim;
        double sum = 0.0;
        for (int d = 0; d < dim; ++d) sum += xr[d];
        float mu = (float)(sum / dim);
        double var = 0.0;
        for (int d = 0; d < dim; ++d) {
            float v = xr[d] - mu;
            var += (double)v * v;
        }
        float inv = 1.0f / std::sqrt((float)(var / dim) + eps);
        for (int d = 0; d < dim; ++d) {
            yr[d] = (xr[d] - mu) * inv * w[d] + b[d];
        }
    }
}

// Y[M, N] = X[M, K] @ W[N, K]^T + bias[N]
static void linear_fwd(const float * x, const float * w, const float * b, float * y, int M, int N, int K) {
#ifdef _OPENMP
#pragma omp parallel for collapse(2) if(M * N * K >= 65536) schedule(static)
#endif
    for (int m = 0; m < M; ++m) {
        for (int n = 0; n < N; ++n) {
            const float * xm = x + (size_t)m * K;
            const float * wn = w + (size_t)n * K;
            float acc = b ? b[n] : 0.0f;
#ifdef _OPENMP
#pragma omp simd reduction(+:acc)
#endif
            for (int k = 0; k < K; ++k) {
                acc += xm[k] * wn[k];
            }
            y[(size_t)m * N + n] = acc;
        }
    }
}

struct EncLayerW {
    std::vector<float> norm1_w, norm1_b;
    std::vector<float> in_proj_w, in_proj_b;
    std::vector<float> out_proj_w, out_proj_b;
    std::vector<float> norm2_w, norm2_b;
    std::vector<float> lin1_w, lin1_b;
    std::vector<float> lin2_w, lin2_b;
};

struct HeadV6 {
    bool loaded = false;
    uint32_t d_in = 4096, d_hid = 384, n_regions = 15, nhead = 8, d_ff = 1536, n_enc = 2;
    float layer_weights[3] = {0.2f, 0.3f, 0.5f};
    std::vector<float> proj_ln_w, proj_ln_b, proj_w, proj_b;
    std::vector<float> geom0_w, geom0_b, geom2_w, geom2_b;
    std::vector<EncLayerW> enc;
    std::vector<float> reg_w, reg_b;
    std::vector<float> sta_w, sta_b;
    std::vector<float> mref0_w, mref0_b, mref2_w, mref2_b;
    std::vector<float> ordq_w, ordq_b, ordk_w, ordk_b;
    std::vector<float> pair0_w, pair0_b, pair2_w, pair2_b;
    float native_ord_logit = 2.5f;
    std::vector<float> gate0_w, gate0_b, gate2_w, gate2_b;

    static bool read_vec(std::ifstream & f, std::vector<float> & v, size_t n) {
        v.resize(n);
        return (bool)f.read(reinterpret_cast<char *>(v.data()), n * sizeof(float));
    }

    bool load(const std::string & path) {
        std::ifstream f(path, std::ios::binary);
        if (!f) return false;
        char magic[8];
        f.read(magic, 8);
        if (!f || std::memcmp(magic, "HEADV601", 8) != 0) return false;
        uint32_t hdr[6];
        f.read(reinterpret_cast<char *>(hdr), sizeof(hdr));
        d_in = hdr[0]; d_hid = hdr[1]; n_regions = hdr[2]; nhead = hdr[3]; d_ff = hdr[4]; n_enc = hdr[5];
        f.read(reinterpret_cast<char *>(layer_weights), 3 * sizeof(float));
        if (!read_vec(f, proj_ln_w, d_in) || !read_vec(f, proj_ln_b, d_in)) return false;
        if (!read_vec(f, proj_w, (size_t)d_hid * d_in) || !read_vec(f, proj_b, d_hid)) return false;
        if (!read_vec(f, geom0_w, 64 * 9) || !read_vec(f, geom0_b, 64)) return false;
        if (!read_vec(f, geom2_w, (size_t)d_hid * 64) || !read_vec(f, geom2_b, d_hid)) return false;
        enc.resize(n_enc);
        for (uint32_t l = 0; l < n_enc; ++l) {
            auto & e = enc[l];
            if (!read_vec(f, e.norm1_w, d_hid) || !read_vec(f, e.norm1_b, d_hid)) return false;
            if (!read_vec(f, e.in_proj_w, (size_t)3 * d_hid * d_hid) || !read_vec(f, e.in_proj_b, 3 * d_hid)) return false;
            if (!read_vec(f, e.out_proj_w, (size_t)d_hid * d_hid) || !read_vec(f, e.out_proj_b, d_hid)) return false;
            if (!read_vec(f, e.norm2_w, d_hid) || !read_vec(f, e.norm2_b, d_hid)) return false;
            if (!read_vec(f, e.lin1_w, (size_t)d_ff * d_hid) || !read_vec(f, e.lin1_b, d_ff)) return false;
            if (!read_vec(f, e.lin2_w, (size_t)d_hid * d_ff) || !read_vec(f, e.lin2_b, d_hid)) return false;
        }
        if (!read_vec(f, reg_w, (size_t)n_regions * d_hid) || !read_vec(f, reg_b, n_regions)) return false;
        if (!read_vec(f, sta_w, d_hid) || !read_vec(f, sta_b, 1)) return false;
        if (!read_vec(f, mref0_w, (size_t)128 * d_hid) || !read_vec(f, mref0_b, 128)) return false;
        if (!read_vec(f, mref2_w, 2 * 128) || !read_vec(f, mref2_b, 2)) return false;
        if (!read_vec(f, ordq_w, (size_t)128 * d_hid) || !read_vec(f, ordq_b, 128)) return false;
        if (!read_vec(f, ordk_w, (size_t)128 * d_hid) || !read_vec(f, ordk_b, 128)) return false;
        if (!read_vec(f, pair0_w, 32 * 5) || !read_vec(f, pair0_b, 32)) return false;
        if (!read_vec(f, pair2_w, 32) || !read_vec(f, pair2_b, 1)) return false;
        f.read(reinterpret_cast<char *>(&native_ord_logit), sizeof(float));
        if (!read_vec(f, gate0_w, (size_t)128 * 2 * d_hid) || !read_vec(f, gate0_b, 128)) return false;
        if (!read_vec(f, gate2_w, 128) || !read_vec(f, gate2_b, 1)) return false;
        loaded = (bool)f;
        return loaded;
    }

    struct Pred {
        std::vector<float> reg_logits;
        std::vector<float> sta_logits;
        std::vector<float> mref_logits;
        std::vector<int> reg_id;
        std::vector<float> reg_conf;
        std::vector<float> sta_prob;
        std::vector<float> mrk_prob;
        std::vector<float> ref_prob;
        std::vector<int> order;
        float reord_logit = 0.0f;
        float reorder_prob = 0.0f;
        float max_entropy = 0.0f;
        float mean_entropy = 0.0f;
    };

    Pred predict(const float * h_fused, const float * geom9, int N) const {
        Pred out;
        if (N <= 0) return out;
        int D = (int)d_in, H = (int)d_hid, C = (int)n_regions, nh = (int)nhead, dh = H / nh, FF = (int)d_ff;

        std::vector<float> norm_in((size_t)N * D);
        layernorm_rows(h_fused, proj_ln_w.data(), proj_ln_b.data(), norm_in.data(), N, D);

        std::vector<float> x((size_t)N * H);
        linear_fwd(norm_in.data(), proj_w.data(), proj_b.data(), x.data(), N, H, D);
        for (float & v : x) v = gelu_exact(v);

        std::vector<float> g1((size_t)N * 64), g2((size_t)N * H);
        linear_fwd(geom9, geom0_w.data(), geom0_b.data(), g1.data(), N, 64, 9);
        for (float & v : g1) v = gelu_exact(v);
        linear_fwd(g1.data(), geom2_w.data(), geom2_b.data(), g2.data(), N, H, 64);
        for (size_t i = 0; i < x.size(); ++i) x[i] += g2[i];

        std::vector<float> nx((size_t)N * H), qkv((size_t)N * 3 * H), attn((size_t)N * H), out_a((size_t)N * H);
        std::vector<float> ff1((size_t)N * FF), ff2((size_t)N * H);
        const float scale = 1.0f / std::sqrt((float)dh);

        for (uint32_t l = 0; l < n_enc; ++l) {
            const auto & e = enc[l];
            layernorm_rows(x.data(), e.norm1_w.data(), e.norm1_b.data(), nx.data(), N, H);
            linear_fwd(nx.data(), e.in_proj_w.data(), e.in_proj_b.data(), qkv.data(), N, 3 * H, H);
            std::fill(attn.begin(), attn.end(), 0.0f);
            std::vector<float> scores((size_t)N * N);
            for (int h = 0; h < nh; ++h) {
                int h0 = h * dh;
                for (int i = 0; i < N; ++i) {
                    const float * qi = qkv.data() + (size_t)i * 3 * H + h0;
                    float mx = -1e30f;
                    for (int j = 0; j < N; ++j) {
                        const float * kj = qkv.data() + (size_t)j * 3 * H + H + h0;
                        float s = 0.0f;
                        for (int d = 0; d < dh; ++d) s += qi[d] * kj[d];
                        s *= scale;
                        scores[(size_t)i * N + j] = s;
                        if (s > mx) mx = s;
                    }
                    double sum_e = 0.0;
                    for (int j = 0; j < N; ++j) {
                        float ev = std::exp(scores[(size_t)i * N + j] - mx);
                        scores[(size_t)i * N + j] = ev;
                        sum_e += ev;
                    }
                    float inv_e = 1.0f / (float)sum_e;
                    float * ai = attn.data() + (size_t)i * H + h0;
                    for (int j = 0; j < N; ++j) {
                        float w_ij = scores[(size_t)i * N + j] * inv_e;
                        const float * vj = qkv.data() + (size_t)j * 3 * H + 2 * H + h0;
                        for (int d = 0; d < dh; ++d) ai[d] += w_ij * vj[d];
                    }
                }
            }
            linear_fwd(attn.data(), e.out_proj_w.data(), e.out_proj_b.data(), out_a.data(), N, H, H);
            for (size_t i = 0; i < x.size(); ++i) x[i] += out_a[i];

            layernorm_rows(x.data(), e.norm2_w.data(), e.norm2_b.data(), nx.data(), N, H);
            linear_fwd(nx.data(), e.lin1_w.data(), e.lin1_b.data(), ff1.data(), N, FF, H);
            for (float & v : ff1) v = gelu_exact(v);
            linear_fwd(ff1.data(), e.lin2_w.data(), e.lin2_b.data(), ff2.data(), N, H, FF);
            for (size_t i = 0; i < x.size(); ++i) x[i] += ff2[i];
        }

        std::vector<float> reg_l((size_t)N * C), sta_l(N), mr1((size_t)N * 128), mr2((size_t)N * 2);
        linear_fwd(x.data(), reg_w.data(), reg_b.data(), reg_l.data(), N, C, H);
        linear_fwd(x.data(), sta_w.data(), sta_b.data(), sta_l.data(), N, 1, H);
        linear_fwd(x.data(), mref0_w.data(), mref0_b.data(), mr1.data(), N, 128, H);
        for (float & v : mr1) v = gelu_exact(v);
        linear_fwd(mr1.data(), mref2_w.data(), mref2_b.data(), mr2.data(), N, 2, 128);

        out.reg_logits = reg_l;
        out.sta_logits = sta_l;
        out.mref_logits = mr2;
        out.reg_id.resize(N);
        out.reg_conf.resize(N);
        out.sta_prob.resize(N);
        out.mrk_prob.resize(N);
        out.ref_prob.resize(N);

        double ent_sum = 0.0;
        for (int i = 0; i < N; ++i) {
            const float * rl = reg_l.data() + (size_t)i * C;
            float mx = rl[0];
            int best_c = 0;
            for (int c = 1; c < C; ++c) {
                if (rl[c] > mx) { mx = rl[c]; best_c = c; }
            }
            double se = 0.0;
            for (int c = 0; c < C; ++c) se += std::exp(rl[c] - mx);
            float max_p = 1.0f / (float)se;
            double ent = 0.0;
            for (int c = 0; c < C; ++c) {
                float p = std::exp(rl[c] - mx) * max_p;
                if (c == best_c) out.reg_conf[i] = p;
                if (p > 1e-9f) ent -= (double)p * std::log((double)p);
            }
            out.reg_id[i] = best_c;
            float ef = (float)ent;
            if (ef > out.max_entropy) out.max_entropy = ef;
            ent_sum += ent;
            out.sta_prob[i] = sigmoid_f(sta_l[i]);
            out.mrk_prob[i] = sigmoid_f(mr2[(size_t)i * 2 + 0]);
            out.ref_prob[i] = sigmoid_f(mr2[(size_t)i * 2 + 1]);
        }
        out.mean_entropy = (float)(ent_sum / N);

        // Reorder gate
        std::vector<float> pooled((size_t)2 * H);
        for (int d = 0; d < H; ++d) {
            double s = 0.0;
            float mx = x[d];
            for (int i = 0; i < N; ++i) {
                float v = x[(size_t)i * H + d];
                s += v;
                if (v > mx) mx = v;
            }
            pooled[d] = (float)(s / N);
            pooled[H + d] = mx;
        }
        std::vector<float> gp1(128), gp2(1);
        linear_fwd(pooled.data(), gate0_w.data(), gate0_b.data(), gp1.data(), 1, 128, 2 * H);
        for (float & v : gp1) v = gelu_exact(v);
        linear_fwd(gp1.data(), gate2_w.data(), gate2_b.data(), gp2.data(), 1, 1, 128);
        out.reord_logit = gp2[0];
        out.reorder_prob = sigmoid_f(gp2[0]);

        out.order.resize(N);
        for (int i = 0; i < N; ++i) out.order[i] = i;
        if (out.reorder_prob >= 0.5f && N >= 2) {
            std::vector<float> oq((size_t)N * 128), ok((size_t)N * 128);
            linear_fwd(x.data(), ordq_w.data(), ordq_b.data(), oq.data(), N, 128, H);
            linear_fwd(x.data(), ordk_w.data(), ordk_b.data(), ok.data(), N, 128, H);
            std::vector<float> pf((size_t)N * N * 5), p1((size_t)N * N * 32), p2((size_t)N * N);
            float denom = (float)std::max(N - 1, 1);
            for (int i = 0; i < N; ++i) {
                float xi = geom9[(size_t)i * 9 + 0], yi = geom9[(size_t)i * 9 + 1];
                for (int j = 0; j < N; ++j) {
                    float dx = geom9[(size_t)j * 9 + 0] - xi;
                    float dy = geom9[(size_t)j * 9 + 1] - yi;
                    float * dst = pf.data() + ((size_t)i * N + j) * 5;
                    dst[0] = (i < j) ? 1.0f : 0.0f;
                    dst[1] = (float)(j - i) / denom;
                    dst[2] = dx;
                    dst[3] = dy;
                    dst[4] = (std::fabs(dx) < 0.08f) ? 1.0f : 0.0f;
                }
            }
            linear_fwd(pf.data(), pair0_w.data(), pair0_b.data(), p1.data(), N * N, 32, 5);
            for (float & v : p1) v = gelu_exact(v);
            linear_fwd(p1.data(), pair2_w.data(), pair2_b.data(), p2.data(), N * N, 1, 32);

            std::vector<float> delta((size_t)N * N);
            float inv_o = 1.0f / std::sqrt(128.0f);
            for (int i = 0; i < N; ++i) {
                for (int j = 0; j < N; ++j) {
                    float s = 0.0f;
                    for (int d = 0; d < 128; ++d) s += oq[(size_t)i * 128 + d] * ok[(size_t)j * 128 + d];
                    delta[(size_t)i * N + j] = s * inv_o + p2[(size_t)i * N + j];
                }
            }
            float nat_scale = softplus_f(native_ord_logit);
            std::vector<float> row_score(N, 0.0f);
            for (int i = 0; i < N; ++i) {
                float rs = 0.0f;
                for (int j = 0; j < N; ++j) {
                    float skew = 0.5f * (delta[(size_t)i * N + j] - delta[(size_t)j * N + i]);
                    float ns = (j > i) ? 1.0f : ((j < i) ? -1.0f : 0.0f);
                    rs += sigmoid_f(2.0f * (nat_scale * ns + skew));
                }
                row_score[i] = rs;
            }
            std::stable_sort(out.order.begin(), out.order.end(), [&](int a, int b) {
                return row_score[a] > row_score[b];
            });
        }
        return out;
    }
};

static std::string compact_prompt_str(const std::string & full_prompt) {
    size_t idx = full_prompt.find("PREV_PAGE_TAIL:");
    if (idx == std::string::npos) idx = full_prompt.find("NEXT_PAGE_HEAD:");
    if (idx == std::string::npos) idx = full_prompt.find("TARGET_PAGE:");
    if (idx == std::string::npos) return full_prompt;
    std::string prefix = "<|im_start|>user\n<__media__>Read the page image and classify each line in TARGET_LINES.\n";
    std::string tail = full_prompt.substr(idx);
    // Keep same trailing tags as manifest prompt if already present
    return prefix + tail;
}

static void parse_lines_and_geom(const std::string & prompt, int & out_n_lines, std::vector<float> & out_geom9) {
    std::vector<std::array<float, 4>> raw;
    std::istringstream iss(prompt);
    std::string ln;
    bool in_tl = false;
    while (std::getline(iss, ln)) {
        if (ln.rfind("TARGET_LINES", 0) == 0) {
            in_tl = true;
            continue;
        }
        if (!in_tl) continue;
        size_t p1 = ln.find(" | ");
        if (p1 == std::string::npos) continue;
        std::string kstr = ln.substr(0, p1);
        while (!kstr.empty() && kstr.back() == ' ') kstr.pop_back();
        while (!kstr.empty() && kstr.front() == ' ') kstr.erase(kstr.begin());
        if (kstr.empty() || !std::all_of(kstr.begin(), kstr.end(), ::isdigit)) continue;
        int k = std::stoi(kstr);
        if (k <= 0) continue;
        if ((int)raw.size() < k) raw.resize(k, {0.0f, 0.0f, 0.0f, 0.0f});
        size_t p2 = ln.find(" | ", p1 + 3);
        std::string coord_str = (p2 == std::string::npos) ? ln.substr(p1 + 3) : ln.substr(p1 + 3, p2 - (p1 + 3));
        std::istringstream css(coord_str);
        std::string tok;
        std::vector<std::string> toks;
        while (std::getline(css, tok, ',')) {
            while (!tok.empty() && tok.front() == ' ') tok.erase(tok.begin());
            while (!tok.empty() && tok.back() == ' ') tok.pop_back();
            if (!tok.empty()) toks.push_back(tok);
        }
        if (toks.size() >= 2 && toks[0] != "-") {
            try {
                raw[k - 1][0] = std::stof(toks[0]) / 100.0f;
                raw[k - 1][1] = std::stof(toks[1]) / 100.0f;
            } catch (...) {}
            for (size_t ti = 2; ti < toks.size(); ++ti) {
                if (toks[ti] == "R") {
                    raw[k - 1][2] = 1.0f;
                } else if (!toks[ti].empty() && toks[ti].back() == 'x') {
                    try {
                        raw[k - 1][3] = std::stof(toks[ti].substr(0, toks[ti].size() - 1)) - 1.0f;
                    } catch (...) {}
                }
            }
        }
    }
    out_n_lines = (int)raw.size();
    out_geom9.resize((size_t)out_n_lines * 9);
    float denom = (float)std::max(out_n_lines - 1, 1);
    for (int i = 0; i < out_n_lines; ++i) {
        float x0 = raw[i][0], y0 = raw[i][1], rf = raw[i][2], rh = raw[i][3];
        float dx_p = (i > 0) ? (x0 - raw[i - 1][0]) : 0.0f;
        float dy_p = (i > 0) ? (y0 - raw[i - 1][1]) : 0.0f;
        float dx_n = (i + 1 < out_n_lines) ? (raw[i + 1][0] - x0) : 0.0f;
        float dy_n = (i + 1 < out_n_lines) ? (raw[i + 1][1] - y0) : 0.0f;
        float * g = out_geom9.data() + (size_t)i * 9;
        g[0] = x0; g[1] = y0; g[2] = rf; g[3] = rh; g[4] = (float)i / denom;
        g[5] = dx_p; g[6] = dy_p; g[7] = dx_n; g[8] = dy_n;
    }
}

struct PrepPage {
    size_t idx = 0;
    size_t total_toks = 0;
    std::string img_path;
    mtmd_input_chunks * chunks = nullptr;
    std::vector<llama_token> text_toks;
    int n_lines = 0;
    std::vector<float> geom9;
    std::vector<uint8_t> suffix_is_out;
    std::vector<int> suffix_line_idx;
};

static void mark_line_end_positions(
    const llama_token * toks,
    size_t n_tok,
    int & n_lines,
    int32_t n_vocab,
    const std::vector<uint8_t> & is_nl_tok,
    llama_token im_end_tok,
    std::vector<uint8_t> & is_out,
    std::vector<int> & line_idx
) {
    is_out.assign(n_tok, 0);
    line_idx.assign(n_tok, -1);
    size_t end_pos = n_tok;
    if (im_end_tok != LLAMA_TOKEN_NULL) {
        for (size_t t = n_tok; t > 0; --t) {
            if (toks[t - 1] == im_end_tok) { end_pos = t - 1; break; }
        }
    }
    if (n_lines > 0 && end_pos >= 1) {
        std::vector<size_t> pos_rev;
        pos_rev.reserve(n_lines);
        pos_rev.push_back(end_pos - 1);
        for (size_t t = end_pos - 1; t > 0 && (int)pos_rev.size() < n_lines; --t) {
            llama_token tk = toks[t - 1];
            if (tk >= 0 && tk < n_vocab && is_nl_tok[tk]) {
                pos_rev.push_back(t - 1);
            }
        }
        std::reverse(pos_rev.begin(), pos_rev.end());
        for (size_t li = 0; li < pos_rev.size(); ++li) {
            size_t p_idx = pos_rev[li];
            is_out[p_idx] = 1;
            line_idx[p_idx] = (int)li;
        }
    } else {
        int lidx = 0;
        for (size_t t = 0; t < n_tok; ++t) {
            llama_token tk = toks[t];
            if ((tk >= 0 && tk < n_vocab && is_nl_tok[tk]) || t + 1 == n_tok) {
                is_out[t] = 1;
                line_idx[t] = lidx++;
            }
        }
        n_lines = lidx;
    }
}

struct TxtTok {
    llama_token tok;
    llama_pos pos;
    int slot;
    int is_out;
    int wave_idx;
    int line_idx;
};

int main(int argc, char ** argv) {
    if (argc == 5 && std::string(argv[1]) == "--test-head") {
        HeadV6 h;
        if (!h.load(argv[2])) { fprintf(stderr, "Failed to load head %s\n", argv[2]); return 1; }
        std::ifstream fi(argv[3], std::ios::binary);
        if (!fi) { fprintf(stderr, "Failed to open %s\n", argv[3]); return 1; }
        uint32_t N = 0;
        fi.read(reinterpret_cast<char *>(&N), sizeof(N));
        size_t ND = (size_t)N * h.d_in;
        std::vector<float> h24(ND), h30(ND), h36(ND), geom((size_t)N * 9);
        fi.read(reinterpret_cast<char *>(h24.data()), ND * sizeof(float));
        fi.read(reinterpret_cast<char *>(h30.data()), ND * sizeof(float));
        fi.read(reinterpret_cast<char *>(h36.data()), ND * sizeof(float));
        fi.read(reinterpret_cast<char *>(geom.data()), (size_t)N * 9 * sizeof(float));
        float mx = std::max({h.layer_weights[0], h.layer_weights[1], h.layer_weights[2]});
        float w[3], ws = 0.0f;
        for (int k = 0; k < 3; ++k) { w[k] = std::exp(h.layer_weights[k] - mx); ws += w[k]; }
        for (int k = 0; k < 3; ++k) w[k] /= ws;
        std::vector<float> hf(ND);
        for (size_t i = 0; i < ND; ++i) hf[i] = w[0] * h24[i] + w[1] * h30[i] + w[2] * h36[i];
        auto pred = h.predict(hf.data(), geom.data(), (int)N);
        std::ofstream fo(argv[4], std::ios::binary);
        fo.write(reinterpret_cast<const char *>(pred.reg_logits.data()), pred.reg_logits.size() * sizeof(float));
        fo.write(reinterpret_cast<const char *>(pred.sta_logits.data()), pred.sta_logits.size() * sizeof(float));
        fo.write(reinterpret_cast<const char *>(pred.mref_logits.data()), pred.mref_logits.size() * sizeof(float));
        fo.write(reinterpret_cast<const char *>(&pred.reord_logit), sizeof(float));
        std::vector<int32_t> ord32(pred.order.begin(), pred.order.end());
        fo.write(reinterpret_cast<const char *>(ord32.data()), ord32.size() * sizeof(int32_t));
        return 0;
    }
    if (argc < 4) {
        fprintf(stderr, "Usage: %s <model.gguf> <mmproj.gguf|NONE> <manifest.tsv> [--multilayer] [--text-only] [--slots 8] [--threads 4] [--n-batch 8192] [--n-ubatch 4096] [--head-weights <bin>] [--out-jsonl <path>] [--compact-prompt] [--n-layers <N>]\n", argv[0]);
        return 1;
    }
    const char * model_path = argv[1];
    const char * mmproj_path = argv[2];
    const char * manifest_path = argv[3];

    bool multilayer = false;
    bool compact_prompt = false;
    bool text_only = false;
    int SLOTS = 8;
    int prod_threads = 4;
    int n_batch_arg = 8192;
    int n_ubatch_arg = 4096;
    int n_ctx_arg = 0;
    int req_layers = 0;
    std::string head_weights_path;
    std::string out_jsonl_path;

    for (int i = 4; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "--multilayer") multilayer = true;
        else if (a == "--compact-prompt") compact_prompt = true;
        else if (a == "--text-only") text_only = true;
        else if (a == "--slots" && i + 1 < argc) SLOTS = std::stoi(argv[++i]);
        else if (a == "--threads" && i + 1 < argc) prod_threads = std::stoi(argv[++i]);
        else if (a == "--n-batch" && i + 1 < argc) n_batch_arg = std::stoi(argv[++i]);
        else if (a == "--n-ubatch" && i + 1 < argc) n_ubatch_arg = std::stoi(argv[++i]);
        else if (a == "--n-ctx" && i + 1 < argc) n_ctx_arg = std::stoi(argv[++i]);
        else if (a == "--n-layers" && i + 1 < argc) req_layers = std::stoi(argv[++i]);
        else if (a == "--head-weights" && i + 1 < argc) head_weights_path = argv[++i];
        else if (a == "--out-jsonl" && i + 1 < argc) out_jsonl_path = argv[++i];
    }
    if (std::string(mmproj_path) == "NONE") text_only = true;

    HeadV6 head;
    if (!head_weights_path.empty()) {
        if (!head.load(head_weights_path)) {
            fprintf(stderr, "Failed to load HeadV6 weights: %s\n", head_weights_path.c_str());
            return 1;
        }
        multilayer = true;
    }

    llama_backend_init();
    auto err_log = [](ggml_log_level level, const char * text, void *) {
        if (level >= GGML_LOG_LEVEL_ERROR) fputs(text, stderr);
    };
    llama_log_set(err_log, nullptr);
    mtmd_helper_log_set(err_log, nullptr);
    llama_model_params mparams = llama_model_default_params();
    mparams.n_gpu_layers = 99;
    llama_model * model = llama_model_load_from_file(model_path, mparams);
    if (!model) { fprintf(stderr, "Failed to load model\n"); return 1; }

    int n_embd = llama_model_n_embd(model);
    int n_mmproj_embd = llama_model_n_embd_inp(model);
    int model_layers = llama_model_n_layer(model);
    if (req_layers > 0 && req_layers != model_layers) {
        fprintf(stderr, "[info] --n-layers=%d requested, loaded GGUF has %d layers\n", req_layers, model_layers);
    }

    const llama_vocab * vocab = llama_model_get_vocab(model);
    int32_t n_vocab = llama_vocab_n_tokens(vocab);
    std::vector<uint8_t> is_nl_tok(n_vocab, 0);
    {
        char buf[256];
        for (int32_t tid = 0; tid < n_vocab; ++tid) {
            int n = llama_token_to_piece(vocab, tid, buf, sizeof(buf), 0, true);
            if (n > 0) {
                for (int k = 0; k < n && k < (int)sizeof(buf); ++k) {
                    if (buf[k] == '\n') { is_nl_tok[tid] = 1; break; }
                }
            }
        }
    }
    llama_token im_end_tok = LLAMA_TOKEN_NULL;
    {
        llama_token tmp[8];
        int n = llama_tokenize(vocab, "<|im_end|>", 10, tmp, 8, false, true);
        if (n > 0) im_end_tok = tmp[0];
    }

    llama_context_params cparams = llama_context_default_params();
    cparams.n_seq_max = SLOTS;
    cparams.kv_unified = true;
    cparams.n_ctx = n_ctx_arg > 0 ? n_ctx_arg : (SLOTS * 2560);
    cparams.n_batch = n_batch_arg;
    cparams.n_ubatch = n_ubatch_arg;
    cparams.embeddings = true;
    cparams.pooling_type = LLAMA_POOLING_TYPE_NONE;
    cparams.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_ENABLED;
    cparams.type_k = GGML_TYPE_F16;
    cparams.type_v = GGML_TYPE_F16;
    llama_context * ctx = llama_init_from_model(model, cparams);
    if (!ctx) { fprintf(stderr, "Failed to create context\n"); return 1; }
    int lay24_inp = model_layers * 2 / 3 + 1;
    int lay30_inp = model_layers * 5 / 6 + 1;
    if (multilayer) {
        if (lay30_inp <= model_layers) {
            llama_set_embeddings_layer_inp(ctx, lay24_inp, true);
            llama_set_embeddings_layer_inp(ctx, lay30_inp, true);
        } else {
            multilayer = false;
        }
    }

    mtmd_context * mctx = nullptr;
    bool use_mrope = false;
    const char * mk = "";
    if (!text_only) {
        mtmd_context_params mtmd_params = mtmd_context_params_default();
        mtmd_params.use_gpu = true;
        mtmd_params.n_threads = std::max(4, prod_threads);
        mctx = mtmd_init_from_file(mmproj_path, model, mtmd_params);
        if (!mctx) { fprintf(stderr, "Failed to init mtmd\n"); return 1; }
        use_mrope = mtmd_decode_use_mrope(mctx);
        mk = mtmd_default_marker();
    }

    std::ifstream mf(manifest_path);
    std::vector<std::pair<std::string, std::string>> jobs;
    std::string mline;
    while (std::getline(mf, mline)) {
        size_t tab = mline.find('\t');
        if (tab == std::string::npos) continue;
        jobs.push_back({mline.substr(0, tab), mline.substr(tab + 1)});
    }
    if (jobs.empty()) { fprintf(stderr, "Empty manifest\n"); return 1; }

    std::ofstream jsonl_out;
    if (!out_jsonl_path.empty()) {
        jsonl_out.open(out_jsonl_path);
    }

    std::mutex q_mtx;
    std::condition_variable q_cv;
    std::deque<PrepPage> ready_q;
    std::atomic<size_t> next_job{0};
    std::atomic<int> active_producers{prod_threads};

    std::vector<std::thread> producers;
    for (int pt = 0; pt < prod_threads; ++pt) {
        producers.emplace_back([&]() {
            while (true) {
                size_t ji = next_job.fetch_add(1);
                if (ji >= jobs.size()) break;

                std::ifstream pf(jobs[ji].second);
                std::stringstream pss;
                pss << pf.rdbuf();
                std::string prompt = pss.str();
                if (compact_prompt) prompt = compact_prompt_str(prompt);

                PrepPage pp;
                pp.idx = ji;
                pp.img_path = jobs[ji].first;
                parse_lines_and_geom(prompt, pp.n_lines, pp.geom9);

                if (text_only) {
                    int max_t = (int)prompt.size() + 32;
                    pp.text_toks.resize(max_t);
                    int nt = llama_tokenize(vocab, prompt.c_str(), (int)prompt.size(), pp.text_toks.data(), max_t, false, true);
                    if (nt < 0) {
                        max_t = -nt + 8;
                        pp.text_toks.resize(max_t);
                        nt = llama_tokenize(vocab, prompt.c_str(), (int)prompt.size(), pp.text_toks.data(), max_t, false, true);
                    }
                    pp.text_toks.resize(std::max(nt, 0));
                    pp.total_toks = pp.text_toks.size();
                    mark_line_end_positions(pp.text_toks.data(), pp.text_toks.size(), pp.n_lines, n_vocab, is_nl_tok, im_end_tok, pp.suffix_is_out, pp.suffix_line_idx);
                } else {
                    size_t mp = prompt.find("<__media__>");
                    if (mp != std::string::npos) prompt.replace(mp, 11, mk);

                    auto bmp_w = mtmd_helper_bitmap_init_from_file(mctx, jobs[ji].first.c_str(), false, {});
                    mtmd_bitmap * bmp = bmp_w.bitmap;
                    mtmd_input_chunks * chunks = mtmd_input_chunks_init();
                    mtmd_input_text inp_txt = { prompt.c_str(), prompt.size(), false, true };
                    const mtmd_bitmap * bmps[1] = { bmp };
                    mtmd_tokenize(mctx, chunks, &inp_txt, bmps, 1);
                    mtmd_bitmap_free(bmp);
                    pp.chunks = chunks;
                    pp.total_toks = mtmd_helper_get_n_tokens(chunks);

                    size_t nc = mtmd_input_chunks_size(chunks);
                    if (nc > 0) {
                        const mtmd_input_chunk * last = mtmd_input_chunks_get(chunks, nc - 1);
                        if (mtmd_input_chunk_get_type(last) == MTMD_INPUT_CHUNK_TYPE_TEXT) {
                            size_t n_tok = 0;
                            const llama_token * toks = mtmd_input_chunk_get_tokens_text(last, &n_tok);
                            mark_line_end_positions(toks, n_tok, pp.n_lines, n_vocab, is_nl_tok, im_end_tok, pp.suffix_is_out, pp.suffix_line_idx);
                        }
                    }
                }

                std::unique_lock<std::mutex> lk(q_mtx);
                q_cv.wait(lk, [&]() { return (int)ready_q.size() < SLOTS * 3; });
                ready_q.push_back(std::move(pp));
                q_cv.notify_all();
            }
            if (active_producers.fetch_sub(1) == 1) {
                std::lock_guard<std::mutex> lk(q_mtx);
                q_cv.notify_all();
            }
        });
    }

    llama_batch_ext * b_ext = llama_batch_ext_init(ctx);
    float lw_soft[3] = {0.0f, 0.0f, 1.0f};
    if (head.loaded) {
        float mx = std::max({head.layer_weights[0], head.layer_weights[1], head.layer_weights[2]});
        float s = 0.0f;
        for (int k = 0; k < 3; ++k) {
            lw_soft[k] = std::exp(head.layer_weights[k] - mx);
            s += lw_soft[k];
        }
        for (int k = 0; k < 3; ++k) lw_soft[k] /= s;
    }

    auto t_all = std::chrono::steady_clock::now();
    double ms_wait = 0.0, ms_vit = 0.0, ms_llm_pre = 0.0, ms_llm_img = 0.0, ms_llm_txt = 0.0, ms_head = 0.0;
    long long tot_line_embds = 0;

    struct SlotImgBuf {
        int slot = 0;
        const mtmd_input_chunk * chunk = nullptr;
        int n_tokens = 0;
        std::vector<float> embd;
        std::vector<mtmd_decoder_pos> rel_pos;
    };

    while (true) {
        std::vector<PrepPage> wave;
        auto tw0 = std::chrono::steady_clock::now();
        {
            std::unique_lock<std::mutex> lk(q_mtx);
            q_cv.wait(lk, [&]() { return !ready_q.empty() || active_producers.load() == 0; });
            size_t wave_toks = 0;
            while (!ready_q.empty() && (int)wave.size() < SLOTS) {
                size_t nt = ready_q.front().total_toks;
                if (!wave.empty() && wave_toks + nt + 512 > (size_t)cparams.n_ctx) break;
                wave_toks += nt;
                wave.push_back(std::move(ready_q.front()));
                ready_q.pop_front();
            }
            if (!wave.empty()) q_cv.notify_all();
        }
        ms_wait += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tw0).count();
        if (wave.empty()) break;

        int W = (int)wave.size();
        llama_memory_clear(llama_get_memory(ctx), true);

        std::vector<llama_pos> slot_npast(W, 0);
        std::vector<TxtTok> pre_toks;
        std::vector<SlotImgBuf> img_bufs;
        std::vector<TxtTok> suf_toks;
        pre_toks.reserve(W * 32);
        suf_toks.reserve(W * 1280);

        // Pass 0: encode ViT chunks per slot and record batched pre/img/suf descriptors
        auto tv0 = std::chrono::steady_clock::now();
        for (int s = 0; s < W; ++s) {
            if (text_only) {
                size_t nt = wave[s].text_toks.size();
                for (size_t t = 0; t < nt; ++t) {
                    int is_o = (t < wave[s].suffix_is_out.size()) ? wave[s].suffix_is_out[t] : 0;
                    int lidx = (t < wave[s].suffix_line_idx.size()) ? wave[s].suffix_line_idx[t] : -1;
                    suf_toks.push_back({wave[s].text_toks[t], slot_npast[s]++, s, is_o, s, lidx});
                }
                continue;
            }
            size_t nc = mtmd_input_chunks_size(wave[s].chunks);
            for (size_t ci = 0; ci < nc; ++ci) {
                const mtmd_input_chunk * ch = mtmd_input_chunks_get(wave[s].chunks, ci);
                auto ctype = mtmd_input_chunk_get_type(ch);
                if (ctype == MTMD_INPUT_CHUNK_TYPE_TEXT) {
                    size_t nt = 0;
                    const llama_token * toks = mtmd_input_chunk_get_tokens_text(ch, &nt);
                    if (ci + 1 < nc) {
                        for (size_t t = 0; t < nt; ++t) {
                            pre_toks.push_back({toks[t], slot_npast[s]++, s, 0, s, -1});
                        }
                    } else {
                        for (size_t t = 0; t < nt; ++t) {
                            int is_o = (t < wave[s].suffix_is_out.size()) ? wave[s].suffix_is_out[t] : 0;
                            int lidx = (t < wave[s].suffix_line_idx.size()) ? wave[s].suffix_line_idx[t] : -1;
                            suf_toks.push_back({toks[t], slot_npast[s]++, s, is_o, s, lidx});
                        }
                    }
                } else if (ctype == MTMD_INPUT_CHUNK_TYPE_IMAGE) {
                    if (mtmd_encode_chunk(mctx, ch) != 0) {
                        fprintf(stderr, "mtmd_encode_chunk failed\n");
                        continue;
                    }
                    const float * vit_embd = mtmd_get_output_embd(mctx);
                    int n_img_toks = (int)mtmd_input_chunk_get_n_tokens(ch);
                    SlotImgBuf sib;
                    sib.slot = s;
                    sib.chunk = ch;
                    sib.n_tokens = n_img_toks;
                    sib.embd.assign(vit_embd, vit_embd + (size_t)n_img_toks * n_mmproj_embd);
                    if (use_mrope) {
                        const auto * itoks = mtmd_input_chunk_get_tokens_image(ch);
                        sib.rel_pos.resize(n_img_toks);
                        mtmd_helper_image_get_decoder_pos(itoks, slot_npast[s], sib.rel_pos.data());
                    }
                    img_bufs.push_back(std::move(sib));
                    slot_npast[s] += mtmd_input_chunk_get_n_pos(ch);
                }
            }
        }
        ms_vit += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tv0).count();

        // Pass 1: wave-batched prefix text tokens across all active slots
        auto tp0 = std::chrono::steady_clock::now();
        for (size_t off = 0; off < pre_toks.size(); off += cparams.n_batch) {
            int n_cur = (int)std::min((size_t)cparams.n_batch, pre_toks.size() - off);
            llama_batch_ext_clear(b_ext);
            for (int j = 0; j < n_cur; ++j) {
                const auto & tk = pre_toks[off + j];
                int32_t idx = llama_batch_ext_add_token(b_ext, tk.slot, tk.tok);
                llama_pos p[4] = {tk.pos, use_mrope ? tk.pos : 0, use_mrope ? tk.pos : 0, use_mrope ? tk.pos : 0};
                llama_batch_ext_set_pos(b_ext, idx, p);
                if (j == 0) llama_batch_ext_set_output_embd(b_ext, idx, true);
            }
            if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, b_ext) != 0) {
                fprintf(stderr, "llama_process prefix failed\n");
            }
        }
        ms_llm_pre += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tp0).count();

        // Pass 2: wave-batched image embeddings across all active slots
        auto ti0 = std::chrono::steady_clock::now();
        if (!img_bufs.empty()) {
            size_t sib_i = 0;
            int tok_in_sib = 0;
            while (sib_i < img_bufs.size()) {
                llama_batch_ext_clear(b_ext);
                int added = 0;
                while (sib_i < img_bufs.size() && added < (int)cparams.n_batch) {
                    const auto & sib = img_bufs[sib_i];
                    int take = std::min(sib.n_tokens - tok_in_sib, (int)cparams.n_batch - added);
                    for (int k = 0; k < take; ++k) {
                        int t = tok_in_sib + k;
                        llama_embd e = { sib.embd.data() + (size_t)t * n_mmproj_embd, 1, (size_t)n_mmproj_embd };
                        int32_t idx = llama_batch_ext_add_embd(b_ext, sib.slot, e);
                        llama_pos p[4];
                        if (use_mrope) {
                            const auto & rp = sib.rel_pos[t];
                            p[0] = (llama_pos)rp.t; p[1] = (llama_pos)rp.y;
                            p[2] = (llama_pos)rp.x; p[3] = (llama_pos)rp.z;
                        } else {
                            p[0] = p[1] = p[2] = p[3] = 0;
                        }
                        llama_batch_ext_set_pos(b_ext, idx, p);
                        if (idx == 0) llama_batch_ext_set_output_embd(b_ext, idx, true);
                    }
                    added += take;
                    tok_in_sib += take;
                    if (tok_in_sib >= sib.n_tokens) { sib_i++; tok_in_sib = 0; }
                }
                if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, b_ext) != 0) {
                    fprintf(stderr, "llama_process img wave failed\n");
                    break;
                }
            }
        }
        ms_llm_img += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - ti0).count();

        // Pass 3: wave-batched suffix text tokens + extract line-end fused embeddings
        std::vector<std::vector<float>> page_fused(W);
        for (int s = 0; s < W; ++s) {
            page_fused[s].resize((size_t)std::max(wave[s].n_lines, 1) * n_embd, 0.0f);
        }

        auto tt0 = std::chrono::steady_clock::now();
        for (size_t off = 0; off < suf_toks.size(); off += cparams.n_batch) {
            int n_cur = (int)std::min((size_t)cparams.n_batch, suf_toks.size() - off);
            llama_batch_ext_clear(b_ext);
            bool any_out = false;
            for (int j = 0; j < n_cur; ++j) {
                const auto & tk = suf_toks[off + j];
                int32_t idx = llama_batch_ext_add_token(b_ext, tk.slot, tk.tok);
                llama_pos p[4] = {tk.pos, use_mrope ? tk.pos : 0, use_mrope ? tk.pos : 0, use_mrope ? tk.pos : 0};
                llama_batch_ext_set_pos(b_ext, idx, p);
                if (tk.is_out) {
                    llama_batch_ext_set_output_embd(b_ext, idx, true);
                    any_out = true;
                }
            }
            if (!any_out && n_cur > 0) {
                llama_batch_ext_set_output_embd(b_ext, 0, true);
            }
            if (llama_process(ctx, LLAMA_PROCESS_TYPE_DECODE, b_ext) != 0) {
                fprintf(stderr, "llama_process suffix failed\n");
                break;
            }
            for (int j = 0; j < n_cur; ++j) {
                const auto & tk = suf_toks[off + j];
                if (!tk.is_out) continue;
                const float * e36 = llama_get_embeddings_ith(ctx, j);
                if (!e36) continue;
                const float * e24 = multilayer ? llama_get_embeddings_layer_inp_ith(ctx, lay24_inp, j) : nullptr;
                const float * e30 = multilayer ? llama_get_embeddings_layer_inp_ith(ctx, lay30_inp, j) : nullptr;

                if (tk.line_idx >= 0 && tk.line_idx < wave[tk.wave_idx].n_lines) {
                    float * dst = page_fused[tk.wave_idx].data() + (size_t)tk.line_idx * n_embd;
                    if (e24 && e30) {
                        for (int d = 0; d < n_embd; ++d) {
                            dst[d] = lw_soft[0] * e24[d] + lw_soft[1] * e30[d] + lw_soft[2] * e36[d];
                        }
                    } else {
                        std::memcpy(dst, e36, (size_t)n_embd * sizeof(float));
                    }
                }
                if (wave[tk.wave_idx].idx == 0 && tk.line_idx == 0) {
                    auto vec_l2 = [&](const float * v) {
                        double s = 0.0;
                        for (int d = 0; d < n_embd; ++d) s += (double)v[d] * v[d];
                        return std::sqrt(s);
                    };
                    printf("PARITY p0_l0: [%.5f, %.5f, %.5f, %.5f] l2=%.5f",
                           e36[0], e36[1], e36[2], e36[3], vec_l2(e36));
                    if (e24 && e30) {
                        printf(" | L24_l2=%.5f L30_l2=%.5f", vec_l2(e24), vec_l2(e30));
                    }
                    printf("\n");
                }
                tot_line_embds++;
            }
        }
        ms_llm_txt += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - tt0).count();

        if (head.loaded) {
            auto th0 = std::chrono::steady_clock::now();
            std::vector<HeadV6::Pred> wave_preds(W);
            for (int s = 0; s < W; ++s) {
                int nl = wave[s].n_lines;
                if (nl > 0) {
                    wave_preds[s] = head.predict(page_fused[s].data(), wave[s].geom9.data(), nl);
                }
            }
            if (jsonl_out.is_open()) {
                for (int s = 0; s < W; ++s) {
                    int nl = wave[s].n_lines;
                    if (nl <= 0) continue;
                    const auto & pred = wave_preds[s];
                    jsonl_out << "{\"idx\":" << wave[s].idx
                              << ",\"image\":\"" << wave[s].img_path << "\""
                              << ",\"max_ent\":" << pred.max_entropy
                              << ",\"mean_ent\":" << pred.mean_entropy
                              << ",\"reorder_prob\":" << pred.reorder_prob
                              << ",\"lines\":[";
                    for (int oi = 0; oi < nl; ++oi) {
                        int k = pred.order[oi];
                        if (oi > 0) jsonl_out << ",";
                        jsonl_out << "{\"line\":" << (k + 1)
                                  << ",\"region\":\"" << kRegions[pred.reg_id[k]] << "\""
                                  << ",\"starts\":" << (pred.sta_prob[k] >= 0.5f ? "true" : "false")
                                  << ",\"m\":" << (pred.mrk_prob[k] >= 0.5f ? "true" : "false")
                                  << ",\"r\":" << (pred.ref_prob[k] >= 0.5f ? "true" : "false") << "}";
                    }
                    jsonl_out << "]}\n";
                }
            }
            ms_head += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - th0).count();
        }

        for (auto & pp : wave) { if (pp.chunks) mtmd_input_chunks_free(pp.chunks); }
    }

    llama_batch_ext_free(b_ext);
    for (auto & th : producers) th.join();
    if (jsonl_out.is_open()) jsonl_out.flush();

    double dt = std::chrono::duration<double>(std::chrono::steady_clock::now() - t_all).count();
    double np = (double)jobs.size();
    printf("CPP_BATCHED%s | slots=%d threads=%d | pages=%zu | wall=%.2fs (%.3f s/page = %.0f pages/hr) | embd=%d line_embds=%lld | wait=%.1f vit=%.1f pre=%.1f img=%.1f txt=%.1f head=%.1f ms/p\n",
           multilayer ? "_L24L30L36" : "", SLOTS, prod_threads, jobs.size(), dt, dt / np, 3600.0 * np / dt,
           n_embd, tot_line_embds, ms_wait / np, ms_vit / np, ms_llm_pre / np, ms_llm_img / np, ms_llm_txt / np, ms_head / np);

    if (mctx) mtmd_free(mctx);
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
