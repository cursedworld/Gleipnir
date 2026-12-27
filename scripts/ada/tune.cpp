// Compile inside the pinned Basalt tree. Reuse its synthetic GGUF generators
// and compare captured kernels to single-column native MMVQ, bit for bit.
#define main upstream_wide_main
#include "tests/kernels/mmvq_wide_parity.cpp"
#undef main
#include "src/kernels/cuda/native_mmvq_wide.hpp"
#include <array>

namespace K = basalt::kernels;
void check(cudaError_t e) {
    if (e != cudaSuccess) throw std::runtime_error(cudaGetErrorString(e));
}

void measure(int k, int m, int n, cudaStream_t s) {
    CaseBufs b;
    std::mt19937 rng(1400 + k + m + n);
    std::vector<uint8_t> w;
    fill_weights(w, FORMATS[2], k, m, rng);
    std::vector<float> x(k*n);
    for (auto& f : x) f = float(int(rng()%1024)-512)/127;
    size_t bytes = m*n*sizeof(float);
    check(cudaMalloc(&b.w,w.size()));
    check(cudaMalloc(&b.x,x.size()*sizeof(float)));
    check(cudaMalloc(&b.xq,K::native_q8_1_bytes(k,n)));
    check(cudaMalloc(&b.y_ref,bytes));
    check(cudaMalloc(&b.y_wide,bytes));
    check(cudaMemcpy(b.w,w.data(),w.size(),cudaMemcpyHostToDevice));
    check(cudaMemcpy(b.x,x.data(),x.size()*sizeof(float),cudaMemcpyHostToDevice));
    K::native_quantize_q8_1(b.x,b.xq,k,n,s);
    for (int j=0;j<n;++j)
        K::native_q5_k_mmvq(b.w,b.xq+j*K::native_q8_1_bytes(k,1),b.y_ref+j*m,k,m,1,s);
    check(cudaStreamSynchronize(s));
    std::vector<float> ref(m*n), got(m*n);
    check(cudaMemcpy(ref.data(),b.y_ref,bytes,cudaMemcpyDeviceToHost));
    for (float v : ref) if (!std::isfinite(v)) throw std::runtime_error("nonfinite reference");
    cudaGraphExec_t exec[2]{};
    for (int tc : {0,1}) {
        auto launch = [&] {
            if (!tc) K::native_q5_k_mmvq(b.w,b.xq,b.y_wide,k,m,n,s);
            else if (!K::detail::launch_kquant_wide(13,b.w,b.xq,b.y_wide,k,m,n,s))
                throw std::runtime_error("MMA unavailable");
        };
        launch();
        check(cudaStreamSynchronize(s));
        check(cudaMemsetAsync(b.y_wide,0xff,bytes,s));
        cudaGraph_t graph{};
        check(cudaStreamBeginCapture(s,cudaStreamCaptureModeThreadLocal));
        launch();
        check(cudaStreamEndCapture(s,&graph));
        check(cudaGraphInstantiate(&exec[tc],graph,nullptr,nullptr,0));
        check(cudaGraphDestroy(graph));
        check(cudaGraphLaunch(exec[tc],s));
        check(cudaStreamSynchronize(s));
        check(cudaMemcpy(got.data(),b.y_wide,bytes,cudaMemcpyDeviceToHost));
        if (memcmp(got.data(),ref.data(),bytes)) {
            std::fprintf(stderr, "Q5_K mismatch k=%d m=%d n=%d MMA=%d\n", k,m,n,tc);
            throw std::runtime_error("Q5_K parity failed");
        }
    }
    cudaEvent_t a{}, z{};
    check(cudaEventCreate(&a));
    check(cudaEventCreate(&z));
    std::array<float,9> times[2];
    for (int i=0;i<9;++i) for (int j=0;j<2;++j) {
        int t=(i+j)%2;
        check(cudaEventRecord(a,s));
        for (int r=0;r<64;++r) check(cudaGraphLaunch(exec[t],s));
        check(cudaEventRecord(z,s));
        check(cudaEventSynchronize(z));
        check(cudaEventElapsedTime(&times[t][i],a,z));
    }
    for (auto& series:times) std::sort(series.begin(),series.end());
    std::printf("%d %d %d %.3f %.3f\n",k,m,n,times[0][4]*1000/64,times[1][4]*1000/64);
    for (auto e:exec) check(cudaGraphExecDestroy(e));
    check(cudaEventDestroy(a));
    check(cudaEventDestroy(z));
}

int main() try {
    cudaDeviceProp p{};
    check(cudaGetDeviceProperties(&p,0));
    if (p.major!=8 || p.minor!=9 || p.multiProcessorCount!=56) return 2;
    size_t free_bytes,total;
    check(cudaMemGetInfo(&free_bytes,&total));
    if (free_bytes < (size_t(2)<<30)) return 3;
    cudaStream_t s{};
    check(cudaStreamCreateWithFlags(&s,cudaStreamNonBlocking));
    K::native_mmvq_set_multi_exact(true);
    for (Shape h : {Shape{2048,512}, {512,2048}, {2048,2048}, {2048,4096}, {4096,2048}, {2048,8192}, {2048,65536},
                    {2048,1024}, {2048,3072}, {2048,6144}, {2048,16384}, {2048,24000}, {2048,32768},
                    {512,512}, {4096,4096}})
        for (int n=3;n<=8;++n) measure(h.n_in,h.n_out,n,s);
    check(cudaStreamDestroy(s));
    return 0;
} catch(const std::exception& e) {
    std::fprintf(stderr,"%s\n",e.what());
    return 1;
}
